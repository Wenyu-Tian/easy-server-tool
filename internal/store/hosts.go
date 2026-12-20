package store

import (
	"database/sql"
	"errors"
	"regexp"
	"sort"
	"strings"

	"github.com/nebula-console/nebula/internal/crypto"
	"github.com/nebula-console/nebula/internal/models"
)

func (s *Store) toPublic(r models.HostRecord) models.HostPublic {
	return models.HostPublic{
		ID: r.ID, Name: r.Name, Host: r.Host, Port: r.Port, Username: r.Username, AuthType: r.AuthType,
		HasPassword: r.Password != "", HasKey: r.PrivateKey != "", HasPassphrase: r.Passphrase != "",
		Group: r.Group, Color: r.Color, Notes: r.Notes,
		LastStatus: r.LastStatus, LastCheckedAt: r.LastCheckedAt, LastError: r.LastError,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
}

func scanHost(sc interface{ Scan(...any) error }) (models.HostRecord, error) {
	var r models.HostRecord
	err := sc.Scan(&r.ID, &r.Name, &r.Host, &r.Port, &r.Username, &r.AuthType, &r.Password, &r.PrivateKey, &r.Passphrase,
		&r.Group, &r.Color, &r.Notes, &r.LastStatus, &r.LastCheckedAt, &r.LastError, &r.CreatedAt, &r.UpdatedAt)
	return r, err
}

const hostCols = `id,name,host,port,username,auth_type,password,private_key,passphrase,grp,color,notes,last_status,last_checked_at,last_error,created_at,updated_at`

func (s *Store) loadHosts() ([]models.HostRecord, error) {
	rows, err := s.DB.Query(`SELECT ` + hostCols + ` FROM hosts`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []models.HostRecord
	for rows.Next() {
		r, err := scanHost(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) ListHosts() ([]models.HostPublic, error) {
	recs, err := s.loadHosts()
	if err != nil {
		return nil, err
	}
	out := make([]models.HostPublic, 0, len(recs))
	for _, r := range recs {
		out = append(out, s.toPublic(r))
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Group != out[j].Group {
			return out[i].Group < out[j].Group
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

func (s *Store) GetHostPublic(id string) (*models.HostPublic, error) {
	var r models.HostRecord
	err := s.DB.QueryRow(`SELECT `+hostCols+` FROM hosts WHERE id=?`, id).Scan(&r.ID, &r.Name, &r.Host, &r.Port, &r.Username, &r.AuthType, &r.Password, &r.PrivateKey, &r.Passphrase,
		&r.Group, &r.Color, &r.Notes, &r.LastStatus, &r.LastCheckedAt, &r.LastError, &r.CreatedAt, &r.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	p := s.toPublic(r)
	return &p, nil
}

// GetHostCredentials returns the host record with decrypted secrets (server-side only).
func (s *Store) GetHostCredentials(id string) (*models.HostRecord, error) {
	var r models.HostRecord
	err := s.DB.QueryRow(`SELECT `+hostCols+` FROM hosts WHERE id=?`, id).Scan(&r.ID, &r.Name, &r.Host, &r.Port, &r.Username, &r.AuthType, &r.Password, &r.PrivateKey, &r.Passphrase,
		&r.Group, &r.Color, &r.Notes, &r.LastStatus, &r.LastCheckedAt, &r.LastError, &r.CreatedAt, &r.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	for _, f := range []*string{&r.Password, &r.PrivateKey, &r.Passphrase} {
		if *f != "" {
			plain, derr := crypto.DecryptSecret(*f)
			if derr != nil {
				return nil, derr
			}
			*f = plain
		}
	}
	return &r, nil
}

var colorRe = regexp.MustCompile(`^#[0-9a-fA-F]{3,8}$`)

type HostInput struct {
	Name       *string `json:"name"`
	Host       *string `json:"host"`
	Port       *int    `json:"port"`
	Username   *string `json:"username"`
	AuthType   *string `json:"authType"`
	Password   *string `json:"password"`
	PrivateKey *string `json:"privateKey"`
	Passphrase *string `json:"passphrase"`
	KeepSecret bool    `json:"keepSecret"`
	Group      *string `json:"group"`
	Color      *string `json:"color"`
	Notes      *string `json:"notes"`
}

func validateHostInput(in HostInput, partial bool) []string {
	var errs []string
	if !partial || in.Name != nil {
		v := ""
		if in.Name != nil {
			v = strings.TrimSpace(*in.Name)
		}
		if v == "" {
			errs = append(errs, "主机名称不能为空")
		} else if len([]rune(v)) > 60 {
			errs = append(errs, "主机名称不能超过 60 个字符")
		}
	}
	if !partial || in.Host != nil {
		v := ""
		if in.Host != nil {
			v = strings.TrimSpace(*in.Host)
		}
		if v == "" {
			errs = append(errs, "主机地址不能为空")
		} else if strings.ContainsAny(v, " \t\r\n") {
			errs = append(errs, "主机地址不能包含空格")
		} else if len(v) > 255 {
			errs = append(errs, "主机地址过长")
		}
	}
	if !partial || in.Port != nil {
		if in.Port == nil || *in.Port < 1 || *in.Port > 65535 {
			errs = append(errs, "端口必须是 1-65535 之间的整数")
		}
	}
	if !partial || in.Username != nil {
		v := ""
		if in.Username != nil {
			v = strings.TrimSpace(*in.Username)
		}
		if v == "" {
			errs = append(errs, "用户名不能为空")
		} else if strings.ContainsAny(v, " \t\r\n") {
			errs = append(errs, "用户名不能包含空格")
		}
	}
	if !partial || in.AuthType != nil {
		v := ""
		if in.AuthType != nil {
			v = *in.AuthType
		}
		if v != "password" && v != "privateKey" {
			errs = append(errs, "认证方式必须是 password 或 privateKey")
		}
	}
	if in.Group != nil && len([]rune(strings.TrimSpace(*in.Group))) > 30 {
		errs = append(errs, "分组名称不能超过 30 个字符")
	}
	if in.Notes != nil && len([]rune(strings.TrimSpace(*in.Notes))) > 500 {
		errs = append(errs, "备注不能超过 500 个字符")
	}
	if in.Color != nil && *in.Color != "" && !colorRe.MatchString(*in.Color) {
		errs = append(errs, "颜色格式无效")
	}
	return errs
}

func (s *Store) CreateHost(in HostInput) (*models.HostPublic, string, []string, error) {
	errs := validateHostInput(in, false)
	if len(errs) > 0 {
		return nil, errs[0], errs, nil
	}
	auth := *in.AuthType
	if auth == "password" && (in.Password == nil || *in.Password == "") {
		return nil, "密码认证方式需要填写密码", []string{"密码认证方式需要填写密码"}, nil
	}
	if auth == "privateKey" && (in.PrivateKey == nil || *in.PrivateKey == "") {
		return nil, "私钥认证方式需要粘贴私钥内容", []string{"私钥认证方式需要粘贴私钥内容"}, nil
	}
	ts := NowISO()
	r := models.HostRecord{
		ID: NewID("host"), Name: strings.TrimSpace(*in.Name), Host: strings.TrimSpace(*in.Host), Port: *in.Port,
		Username: strings.TrimSpace(*in.Username), AuthType: auth, Group: "未分组", Color: "#22d3ee",
		LastStatus: "unknown", CreatedAt: ts, UpdatedAt: ts,
	}
	if auth == "password" {
		enc, err := crypto.EncryptSecret(*in.Password)
		if err != nil {
			return nil, "加密失败", nil, err
		}
		r.Password = enc
	} else {
		enc, err := crypto.EncryptSecret(*in.PrivateKey)
		if err != nil {
			return nil, "加密失败", nil, err
		}
		r.PrivateKey = enc
		if in.Passphrase != nil && *in.Passphrase != "" {
			ep, err := crypto.EncryptSecret(*in.Passphrase)
			if err != nil {
				return nil, "加密失败", nil, err
			}
			r.Passphrase = ep
		}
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
		return nil, "保存主机失败", nil, err
	}
	p := s.toPublic(r)
	return &p, "", nil, nil
}

func (s *Store) UpdateHost(id string, in HostInput) (*models.HostPublic, string, []string, int, error) {
	s.Lock()
	defer s.Unlock()
	var cur models.HostRecord
	err := s.DB.QueryRow(`SELECT `+hostCols+` FROM hosts WHERE id=?`, id).Scan(&cur.ID, &cur.Name, &cur.Host, &cur.Port, &cur.Username, &cur.AuthType, &cur.Password, &cur.PrivateKey, &cur.Passphrase,
		&cur.Group, &cur.Color, &cur.Notes, &cur.LastStatus, &cur.LastCheckedAt, &cur.LastError, &cur.CreatedAt, &cur.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, "主机不存在", nil, 404, nil
	}
	if err != nil {
		return nil, "读取主机失败", nil, 500, err
	}
	if errs := validateHostInput(in, true); len(errs) > 0 {
		return nil, errs[0], errs, 400, nil
	}
	next := cur
	if in.Name != nil {
		next.Name = strings.TrimSpace(*in.Name)
	}
	if in.Host != nil {
		next.Host = strings.TrimSpace(*in.Host)
	}
	if in.Port != nil {
		next.Port = *in.Port
	}
	if in.Username != nil {
		next.Username = strings.TrimSpace(*in.Username)
	}
	if in.AuthType != nil {
		next.AuthType = *in.AuthType
	}
	if in.Group != nil {
		next.Group = strings.TrimSpace(*in.Group)
	}
	if in.Notes != nil {
		next.Notes = strings.TrimSpace(*in.Notes)
	}
	if in.Color != nil && *in.Color != "" {
		next.Color = *in.Color
	}
	if next.Group == "" {
		next.Group = "未分组"
	}
	if next.Color == "" {
		next.Color = "#22d3ee"
	}
	keep := in.KeepSecret
	if next.AuthType == "password" {
		next.PrivateKey = ""
		next.Passphrase = ""
		if in.Password != nil && *in.Password != "" {
			enc, e := crypto.EncryptSecret(*in.Password)
			if e != nil {
				return nil, "加密失败", nil, 500, e
			}
			next.Password = enc
		} else if !keep && in.Password != nil && *in.Password == "" {
			next.Password = ""
		} else if !keep && in.Password == nil && cur.Password == "" {
			return nil, "密码认证方式需要填写密码", nil, 400, nil
		}
		if next.Password == "" && !keep {
			return nil, "密码认证方式需要填写密码", nil, 400, nil
		}
		if next.Password == "" && keep && cur.AuthType == "privateKey" {
			return nil, "已切换为密码认证，请填写密码", nil, 400, nil
		}
	} else {
		next.Password = ""
		if in.PrivateKey != nil && *in.PrivateKey != "" {
			enc, e := crypto.EncryptSecret(*in.PrivateKey)
			if e != nil {
				return nil, "加密失败", nil, 500, e
			}
			next.PrivateKey = enc
		} else if keep && cur.PrivateKey != "" {
			next.PrivateKey = cur.PrivateKey
		} else if !keep && (in.PrivateKey == nil || *in.PrivateKey == "") {
			return nil, "私钥认证方式需要粘贴私钥内容", nil, 400, nil
		}
		if in.Passphrase != nil && *in.Passphrase != "" {
			ep, e := crypto.EncryptSecret(*in.Passphrase)
			if e != nil {
				return nil, "加密失败", nil, 500, e
			}
			next.Passphrase = ep
		} else if in.Passphrase != nil && *in.Passphrase == "" && !keep {
			next.Passphrase = ""
		} else if keep && cur.AuthType != "privateKey" {
			next.Passphrase = ""
		}
		if next.PrivateKey == "" {
			return nil, "私钥认证方式需要粘贴私钥内容", nil, 400, nil
		}
	}
	next.UpdatedAt = NowISO()
	_, err = s.DB.Exec(`UPDATE hosts SET name=?,host=?,port=?,username=?,auth_type=?,password=?,private_key=?,passphrase=?,grp=?,color=?,notes=?,updated_at=? WHERE id=?`,
		next.Name, next.Host, next.Port, next.Username, next.AuthType, next.Password, next.PrivateKey, next.Passphrase, next.Group, next.Color, next.Notes, next.UpdatedAt, id)
	if err != nil {
		return nil, "更新主机失败", nil, 500, err
	}
	p := s.toPublic(next)
	return &p, "", nil, 200, nil
}

func (s *Store) DeleteHost(id string) (*models.HostPublic, string, int, error) {
	s.Lock()
	defer s.Unlock()
	var cur models.HostRecord
	err := s.DB.QueryRow(`SELECT `+hostCols+` FROM hosts WHERE id=?`, id).Scan(&cur.ID, &cur.Name, &cur.Host, &cur.Port, &cur.Username, &cur.AuthType, &cur.Password, &cur.PrivateKey, &cur.Passphrase,
		&cur.Group, &cur.Color, &cur.Notes, &cur.LastStatus, &cur.LastCheckedAt, &cur.LastError, &cur.CreatedAt, &cur.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, "主机不存在", 404, nil
	}
	if err != nil {
		return nil, "删除主机失败", 500, err
	}
	if _, err := s.DB.Exec(`DELETE FROM hosts WHERE id=?`, id); err != nil {
		return nil, "删除主机失败", 500, err
	}
	p := s.toPublic(cur)
	return &p, "", 200, nil
}

func (s *Store) UpdateHostStatus(id, status, lastErr string) (*models.HostPublic, error) {
	ls := "offline"
	if status == "online" {
		ls = "online"
		lastErr = ""
	} else if lastErr == "" {
		lastErr = "连接失败"
	}
	res, err := s.DB.Exec(`UPDATE hosts SET last_status=?, last_checked_at=?, last_error=? WHERE id=?`, ls, NowISO(), lastErr, id)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, nil
	}
	return s.GetHostPublic(id)
}
