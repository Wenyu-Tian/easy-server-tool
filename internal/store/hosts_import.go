package store

import (
	"database/sql"
	"errors"
	"strings"

	"github.com/nebula-console/nebula/internal/crypto"
	"github.com/nebula-console/nebula/internal/models"
)

/*
体验增强 —— 主机导入 / 备份恢复专用的存储辅助方法。

与 CreateHost 的区别：允许凭据为空（例如导入不含密钥的明文备份，或暂未补全
私钥的 SSH config 主机），使 HostPublic.hasPassword / hasKey 如实为 false，
用户之后可在编辑主机对话框中补全凭据。
*/

func encryptImportedSecrets(r *models.HostRecord, password, privateKey, passphrase string) error {
	if r.AuthType == "password" {
		r.PrivateKey = ""
		r.Passphrase = ""
		if password != "" {
			enc, err := crypto.EncryptSecret(password)
			if err != nil {
				return errors.New("加密失败")
			}
			r.Password = enc
		}
		return nil
	}
	r.Password = ""
	if privateKey != "" {
		enc, err := crypto.EncryptSecret(privateKey)
		if err != nil {
			return errors.New("加密失败")
		}
		r.PrivateKey = enc
	}
	if passphrase != "" {
		ep, err := crypto.EncryptSecret(passphrase)
		if err != nil {
			return errors.New("加密失败")
		}
		r.Passphrase = ep
	}
	return nil
}

// CreateHostImport validates a host without requiring credentials and inserts it.
// Returns (host, errs, err); errs are user-facing validation errors (400).
func (s *Store) CreateHostImport(in HostInput) (*models.HostPublic, []string, error) {
	if errs := validateHostInput(in, false); len(errs) > 0 {
		return nil, errs, nil
	}
	auth := *in.AuthType
	ts := NowISO()
	r := models.HostRecord{
		ID: NewID("host"), Name: strings.TrimSpace(*in.Name), Host: strings.TrimSpace(*in.Host), Port: *in.Port,
		Username: strings.TrimSpace(*in.Username), AuthType: auth, Group: "未分组", Color: "#22d3ee",
		LastStatus: "unknown", CreatedAt: ts, UpdatedAt: ts,
	}
	pw, pk, pp := "", "", ""
	if in.Password != nil {
		pw = *in.Password
	}
	if in.PrivateKey != nil {
		pk = *in.PrivateKey
	}
	if in.Passphrase != nil {
		pp = *in.Passphrase
	}
	if err := encryptImportedSecrets(&r, pw, pk, pp); err != nil {
		return nil, nil, err
	}
	if in.Group != nil && strings.TrimSpace(*in.Group) != "" {
		r.Group = strings.TrimSpace(*in.Group)
	}
	if in.Color != nil && *in.Color != "" {
		r.Color = *in.Color
	}
	if in.Notes != nil {
		r.Notes = strings.TrimSpace(*in.Notes)
	}
	_, err := s.DB.Exec(`INSERT INTO hosts(`+hostCols+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		r.ID, r.Name, r.Host, r.Port, r.Username, r.AuthType, r.Password, r.PrivateKey, r.Passphrase, r.Group, r.Color, r.Notes,
		r.LastStatus, r.LastCheckedAt, r.LastError, r.CreatedAt, r.UpdatedAt)
	if err != nil {
		return nil, nil, err
	}
	p := s.toPublic(r)
	return &p, nil, nil
}

// OverwriteHostImport replaces the editable fields of an existing host from a
// backup record. Empty incoming secrets preserve the existing ciphertext when
// the auth type is unchanged; otherwise the secret is cleared.
func (s *Store) OverwriteHostImport(id string, in HostInput) (*models.HostPublic, []string, error) {
	s.Lock()
	defer s.Unlock()
	if errs := validateHostInput(in, false); len(errs) > 0 {
		return nil, errs, nil
	}
	var cur models.HostRecord
	err := s.DB.QueryRow(`SELECT `+hostCols+` FROM hosts WHERE id=?`, id).Scan(&cur.ID, &cur.Name, &cur.Host, &cur.Port, &cur.Username, &cur.AuthType, &cur.Password, &cur.PrivateKey, &cur.Passphrase,
		&cur.Group, &cur.Color, &cur.Notes, &cur.LastStatus, &cur.LastCheckedAt, &cur.LastError, &cur.CreatedAt, &cur.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, []string{"主机不存在"}, nil
	}
	if err != nil {
		return nil, nil, err
	}
	next := cur
	next.Name = strings.TrimSpace(*in.Name)
	next.Host = strings.TrimSpace(*in.Host)
	next.Port = *in.Port
	next.Username = strings.TrimSpace(*in.Username)
	next.AuthType = *in.AuthType
	if in.Group != nil && strings.TrimSpace(*in.Group) != "" {
		next.Group = strings.TrimSpace(*in.Group)
	}
	if in.Color != nil && *in.Color != "" {
		next.Color = *in.Color
	}
	if in.Notes != nil {
		next.Notes = strings.TrimSpace(*in.Notes)
	}
	pw, pk, pp := "", "", ""
	if in.Password != nil {
		pw = *in.Password
	}
	if in.PrivateKey != nil {
		pk = *in.PrivateKey
	}
	if in.Passphrase != nil {
		pp = *in.Passphrase
	}
	sameAuth := cur.AuthType == next.AuthType
	if next.AuthType == "password" {
		if pw != "" {
			enc, e := crypto.EncryptSecret(pw)
			if e != nil {
				return nil, nil, errors.New("加密失败")
			}
			next.Password = enc
		} else if sameAuth && cur.Password != "" {
			next.Password = cur.Password
		} else {
			next.Password = ""
		}
		next.PrivateKey = ""
		next.Passphrase = ""
	} else {
		next.Password = ""
		if pk != "" {
			enc, e := crypto.EncryptSecret(pk)
			if e != nil {
				return nil, nil, errors.New("加密失败")
			}
			next.PrivateKey = enc
		} else if sameAuth && cur.PrivateKey != "" {
			next.PrivateKey = cur.PrivateKey
		} else {
			next.PrivateKey = ""
		}
		if pp != "" {
			enc, e := crypto.EncryptSecret(pp)
			if e != nil {
				return nil, nil, errors.New("加密失败")
			}
			next.Passphrase = enc
		} else if sameAuth && cur.PrivateKey != "" && next.PrivateKey == cur.PrivateKey {
			next.Passphrase = cur.Passphrase
		} else {
			next.Passphrase = ""
		}
	}
	next.UpdatedAt = NowISO()
	_, err = s.DB.Exec(`UPDATE hosts SET name=?,host=?,port=?,username=?,auth_type=?,password=?,private_key=?,passphrase=?,grp=?,color=?,notes=?,updated_at=? WHERE id=?`,
		next.Name, next.Host, next.Port, next.Username, next.AuthType, next.Password, next.PrivateKey, next.Passphrase, next.Group, next.Color, next.Notes, next.UpdatedAt, id)
	if err != nil {
		return nil, nil, err
	}
	p := s.toPublic(next)
	return &p, nil, nil
}
