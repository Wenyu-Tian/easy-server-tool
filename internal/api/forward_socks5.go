package api

import (
	"encoding/binary"
	"net"
	"strconv"
	"time"

	"golang.org/x/crypto/ssh"
)

// Minimal SOCKS5 server for dynamic (-D) forwarding:
//   - no-auth negotiation (0x05 0x00), other methods rejected
//   - only CONNECT (0x01)
//   - ATYP 0x01 IPv4 / 0x03 domain / 0x04 IPv6
//   - dials destination through the SSH client (direct-tcpip)

type socksBuffered struct {
	c   net.Conn
	buf []byte
}

func (s *socksBuffered) readN(n int) ([]byte, error) {
	for len(s.buf) < n {
		tmp := make([]byte, 4096)
		k, err := s.c.Read(tmp)
		if k > 0 {
			s.buf = append(s.buf, tmp[:k]...)
		}
		if err != nil {
			return nil, err
		}
	}
	out := make([]byte, n)
	copy(out, s.buf[:n])
	s.buf = s.buf[n:]
	return out, nil
}

func socksFailReply(rep byte) []byte {
	return []byte{0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0}
}

func socksWrite(c net.Conn, b []byte) {
	_ = c.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_, _ = c.Write(b)
	_ = c.SetWriteDeadline(time.Time{})
}

func (m *forwardManager) handleSocksConn(e *fwdEntry, lc uint64, c net.Conn, sshClient *ssh.Client) {
	sendFail := func(rep byte) {
		socksWrite(c, socksFailReply(rep))
		m.dropConn(e, c)
	}

	// Handshake must not hang forever.
	_ = c.SetDeadline(time.Now().Add(30 * time.Second))
	r := &socksBuffered{c: c}

	// 1) greeting
	verMethod, err := r.readN(2)
	if err != nil {
		m.dropConn(e, c)
		return
	}
	if verMethod[0] != 0x05 {
		sendFail(0x01)
		return
	}
	nMethods := int(verMethod[1])
	methods := []byte{}
	if nMethods > 0 {
		methods, err = r.readN(nMethods)
		if err != nil {
			m.dropConn(e, c)
			return
		}
	}
	hasNoAuth := false
	for _, mt := range methods {
		if mt == 0x00 {
			hasNoAuth = true
			break
		}
	}
	if !hasNoAuth {
		sendFail(0xff)
		return
	}
	socksWrite(c, []byte{0x05, 0x00})

	// 2) request
	hdr, err := r.readN(4)
	if err != nil {
		m.dropConn(e, c)
		return
	}
	if hdr[0] != 0x05 {
		sendFail(0x01)
		return
	}
	if hdr[1] != 0x01 { // only CONNECT
		sendFail(0x07)
		return
	}
	atyp := hdr[3]
	var host string
	switch atyp {
	case 0x01:
		ip, e1 := r.readN(4)
		if e1 != nil {
			m.dropConn(e, c)
			return
		}
		host = net.IP(ip).String()
	case 0x03:
		dl, e1 := r.readN(1)
		if e1 != nil {
			m.dropConn(e, c)
			return
		}
		dom, e2 := r.readN(int(dl[0]))
		if e2 != nil {
			m.dropConn(e, c)
			return
		}
		host = string(dom)
	case 0x04:
		ip, e1 := r.readN(16)
		if e1 != nil {
			m.dropConn(e, c)
			return
		}
		host = net.IP(ip).String()
	default:
		sendFail(0x08)
		return
	}
	portBytes, err := r.readN(2)
	if err != nil {
		m.dropConn(e, c)
		return
	}
	port := int(binary.BigEndian.Uint16(portBytes))
	if host == "" || port == 0 {
		sendFail(0x01)
		return
	}
	leftover := r.buf
	r.buf = nil
	_ = c.SetDeadline(time.Time{})

	dest := net.JoinHostPort(host, strconv.Itoa(port))
	type dialRes struct {
		conn net.Conn
		err  error
	}
	ch := make(chan dialRes, 1)
	go func() {
		conn, derr := sshClient.Dial("tcp", dest)
		ch <- dialRes{conn, derr}
	}()
	var remote net.Conn
	select {
	case res := <-ch:
		if res.err != nil || res.conn == nil {
			sendFail(0x05)
			return
		}
		remote = res.conn
	case <-time.After(forwardDialTimeout):
		go func() {
			res := <-ch
			if res.conn != nil {
				_ = res.conn.Close()
			}
		}()
		sendFail(0x04)
		return
	}

	if !m.trackConn(e, lc, remote) {
		_ = remote.Close()
		m.dropConn(e, c)
		return
	}
	e.connectionCount.Add(1)
	socksWrite(c, []byte{0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
	if len(leftover) > 0 {
		n, _ := remote.Write(leftover)
		e.bytesIn.Add(int64(n))
	}
	m.pipePair(e, c, remote)
}
