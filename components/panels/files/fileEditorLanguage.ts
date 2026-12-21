/**
 * 按文件名/扩展名推断代码语言与语法高亮配置（供 CodeEditorCore 使用）。
 * 所有语言包通过动态 import 按需加载，避免主包体积膨胀。
 */
import type { Extension } from "@codemirror/state";

export type EditorLanguageId =
  | "plaintext"
  | "shell"
  | "python"
  | "javascript"
  | "typescript"
  | "jsx"
  | "tsx"
  | "json"
  | "yaml"
  | "markdown"
  | "html"
  | "css"
  | "scss"
  | "sql"
  | "xml"
  | "go"
  | "cpp"
  | "java"
  | "php"
  | "ruby"
  | "lua"
  | "rust"
  | "properties"
  | "toml"
  | "nginx"
  | "dockerfile"
  | "makefile"
  | "powershell"
  | "perl";

export interface EditorLanguageInfo {
  id: EditorLanguageId;
  label: string;
  /** 用于状态栏与提示 */
  shortLabel: string;
}

const LANG_LABELS: Record<EditorLanguageId, string> = {
  plaintext: "纯文本",
  shell: "Shell",
  python: "Python",
  javascript: "JavaScript",
  typescript: "TypeScript",
  jsx: "JavaScript (JSX)",
  tsx: "TypeScript (TSX)",
  json: "JSON",
  yaml: "YAML",
  markdown: "Markdown",
  html: "HTML",
  css: "CSS",
  scss: "SCSS",
  sql: "SQL",
  xml: "XML",
  go: "Go",
  cpp: "C/C++",
  java: "Java",
  php: "PHP",
  ruby: "Ruby",
  lua: "Lua",
  rust: "Rust",
  properties: "Properties / INI / ENV",
  toml: "TOML",
  nginx: "Nginx Config",
  dockerfile: "Dockerfile",
  makefile: "Makefile",
  powershell: "PowerShell",
  perl: "Perl",
};

const EXT_LANG: Record<string, EditorLanguageId> = {
  // shell
  sh: "shell", bash: "shell", zsh: "shell", ksh: "shell", fish: "shell", ash: "shell", dash: "shell",
  // python
  py: "python", pyw: "python", pyi: "python",
  // javascript / typescript
  js: "javascript", mjs: "javascript", cjs: "javascript",
  ts: "typescript", mts: "typescript", cts: "typescript",
  jsx: "jsx", tsx: "tsx",
  // data / config
  json: "json", jsonc: "json", json5: "json", geojson: "json", webmanifest: "json",
  yaml: "yaml", yml: "yaml",
  md: "markdown", markdown: "markdown", mdx: "markdown",
  html: "html", htm: "html", vue: "html", svelte: "html",
  css: "css",
  scss: "scss", sass: "scss", less: "scss",
  sql: "sql",
  xml: "xml", svg: "xml", xhtml: "xml", plist: "xml", csproj: "xml",
  go: "go",
  c: "cpp", h: "cpp", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp", ino: "cpp",
  java: "java", kt: "java", kts: "java", scala: "java", groovy: "java",
  php: "php", phtml: "php",
  rb: "ruby", rake: "ruby", gemspec: "ruby",
  lua: "lua",
  rs: "rust",
  ini: "properties", cfg: "properties", conf: "nginx", properties: "properties", env: "properties",
  editorconfig: "properties", gitconfig: "properties", npmrc: "properties", yarnrc: "properties",
  gitignore: "properties", gitattributes: "properties", dockerignore: "properties", npmignore: "properties",
  toml: "toml",
  nginx: "nginx",
  dockerfile: "dockerfile",
  mk: "makefile", mak: "makefile", cmake: "makefile",
  ps1: "powershell", psm1: "powershell", psd1: "powershell",
  pl: "perl", pm: "perl",
  txt: "plaintext", log: "plaintext", csv: "plaintext", tsv: "plaintext", rst: "plaintext",
};

const BASE_LANG: Record<string, EditorLanguageId> = {
  ".bashrc": "shell", ".bash_profile": "shell", ".bash_aliases": "shell", ".zshrc": "shell",
  ".zprofile": "shell", ".profile": "shell", ".bash_logout": "shell", ".zlogin": "shell",
  ".env": "properties", ".env.local": "properties", ".env.production": "properties", ".env.development": "properties",
  ".gitconfig": "properties", ".npmrc": "properties", ".yarnrc": "properties", ".editorconfig": "properties",
  ".gitignore": "properties", ".gitattributes": "properties", ".dockerignore": "properties",
  ".pydistutils.cfg": "properties", ".vimrc": "properties", ".inputrc": "properties", ".curlrc": "properties",
  ".wgetrc": "properties", ".htaccess": "nginx", "htpasswd": "properties",
  "dockerfile": "dockerfile", "containerfile": "dockerfile",
  "makefile": "makefile", "gnumakefile": "makefile", "cmakelists.txt": "makefile",
  "nginx.conf": "nginx", "sites-available": "nginx", "sites-enabled": "nginx",
  "docker-compose.yml": "yaml", "docker-compose.yaml": "yaml",
  "go.mod": "go", "go.sum": "plaintext",
  "package.json": "json", "tsconfig.json": "json", "composer.json": "json",
  "requirements.txt": "plaintext", "authorized_keys": "plaintext", "known_hosts": "plaintext",
  "sshd_config": "nginx", "ssh_config": "nginx", "config": "properties",
};

/**
 * 推断编辑语言。`path` 可为完整远端路径或文件名；`content` 可选用于 .conf 内容嗅探。
 */
export function detectLanguage(pathOrName: string, content?: string): EditorLanguageInfo {
  const clean = (pathOrName || "").split(/[\\/]/).pop() || "";
  const lower = clean.toLowerCase();
  const make = (id: EditorLanguageId, suffix?: string): EditorLanguageInfo => ({
    id,
    label: suffix ? `${LANG_LABELS[id]}${suffix}` : LANG_LABELS[id],
    shortLabel: LANG_LABELS[id],
  });

  if (!lower) return make("plaintext");

  // 1. 完整文件名匹配（含隐藏文件，如 .bashrc / .profile / .npmrc）
  if (BASE_LANG[lower]) {
    const id = BASE_LANG[lower];
    // sshd_config / ssh_config 等无扩展名配置
    if (lower === "config" || lower === "sshd_config" || lower === "ssh_config") {
      if (content !== undefined && /^\s*(Host|HostName|User|Port)\b/m.test(content)) return make("properties");
      if (lower !== "config") return make("nginx");
    }
    return make(id);
  }
  // 目录名语义：nginx 配置目录中的 *.conf
  if (lower.endsWith(".conf") && /(^|\/)nginx(\/|$)/i.test(pathOrName)) {
    return make("nginx");
  }
  // .env.* 变体
  if (lower.startsWith(".env.")) return make("properties");

  // 2. 扩展名匹配
  const dot = lower.lastIndexOf(".");
  if (dot > 0) {
    const ext = lower.slice(dot + 1);
    const id = EXT_LANG[ext];
    if (id === "nginx") {
      // *.conf / *.cfg：内容含 nginx 关键字时按 nginx 语法高亮，否则按 properties/ini
      if (content !== undefined && /(^|\n)\s*(server|location|upstream|events|http)\b[^{]*\{|^\s*(listen|server_name|proxy_pass|root|index|include)\s+/m.test(content)) {
        return make("nginx");
      }
      if (content === undefined) return make("nginx");
      return make("properties");
    }
    if (id === "properties" && (ext === "cfg" || ext === "conf")) return make("properties");
    if (id) return make(id);
  }

  // 3. 无扩展名：根据内容嗅探 shebang / 关键字
  if (content !== undefined) {
    const shebang = content.match(/^#!\s*(\S+)(?:\s+(\S+))?/);
    if (shebang) {
      const cmd = `${shebang[1]} ${shebang[2] || ""}`;
      if (/\b(ba|z|k|da|fi)?sh\b/.test(cmd)) return make("shell");
      if (/\bpython/.test(cmd)) return make("python");
      if (/\bnode\b/.test(cmd)) return make("javascript");
      if (/\bruby\b/.test(cmd)) return make("ruby");
      if (/\bperl\b/.test(cmd)) return make("perl");
      if (/\bphp\b/.test(cmd)) return make("php");
      if (/\blua\b/.test(cmd)) return make("lua");
      if (/\bpwsh\b/.test(cmd)) return make("powershell");
    }
  }
  return make("plaintext");
}

/** 常用关键字补全（语言内置 completion 之外的轻量补充） */
const KEYWORDS: Partial<Record<EditorLanguageId, string[]>> = {
  shell: ["if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "case", "esac", "function", "local", "export", "readonly", "return", "echo", "printf", "exit", "set", "source", "sudo", "chmod", "chown", "grep", "sed", "awk", "find", "xargs", "systemctl", "journalctl"],
  python: ["def", "class", "return", "import", "from", "as", "if", "elif", "else", "for", "while", "try", "except", "finally", "with", "lambda", "yield", "pass", "raise", "None", "True", "False", "self", "async", "await"],
  javascript: ["const", "let", "var", "function", "return", "if", "else", "for", "while", "class", "import", "export", "from", "async", "await", "try", "catch", "finally", "throw", "new", "typeof", "instanceof", "null", "undefined", "true", "false"],
  typescript: ["const", "let", "var", "function", "return", "interface", "type", "enum", "class", "implements", "extends", "public", "private", "readonly", "async", "await", "import", "export", "from", "null", "undefined", "true", "false"],
  go: ["package", "import", "func", "return", "if", "else", "for", "range", "switch", "case", "default", "struct", "interface", "type", "var", "const", "go", "defer", "chan", "select", "map", "nil", "error", "true", "false"],
  java: ["public", "private", "protected", "class", "interface", "extends", "implements", "return", "void", "static", "final", "new", "if", "else", "for", "while", "try", "catch", "throws", "null", "true", "false"],
  cpp: ["int", "char", "void", "return", "if", "else", "for", "while", "switch", "case", "struct", "class", "namespace", "include", "define", "const", "static", "unsigned", "sizeof", "nullptr", "true", "false"],
  php: ["function", "return", "if", "else", "elseif", "foreach", "for", "while", "class", "public", "private", "protected", "new", "echo", "namespace", "use", "null", "true", "false"],
  ruby: ["def", "end", "class", "module", "if", "elsif", "else", "unless", "do", "while", "return", "require", "include", "nil", "true", "false"],
  lua: ["function", "local", "end", "if", "then", "elseif", "else", "for", "while", "do", "return", "nil", "true", "false", "require"],
  rust: ["fn", "let", "mut", "pub", "struct", "enum", "impl", "trait", "use", "mod", "match", "if", "else", "for", "while", "loop", "return", "Some", "None", "Ok", "Err", "true", "false"],
  sql: ["SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "TABLE", "INDEX", "ALTER", "DROP", "JOIN", "LEFT", "RIGHT", "INNER", "ON", "GROUP", "BY", "ORDER", "LIMIT", "OFFSET", "HAVING", "AND", "OR", "NOT", "NULL", "AS", "DISTINCT"],
  yaml: ["true", "false", "null", "yes", "no", "on", "off"],
  json: ["true", "false", "null"],
  properties: ["true", "false", "on", "off", "yes", "no"],
  nginx: ["server", "location", "upstream", "events", "http", "server_name", "listen", "root", "index", "proxy_pass", "proxy_set_header", "try_files", "rewrite", "return", "include", "ssl_certificate", "ssl_certificate_key", "add_header", "gzip", "gzip_types", "client_max_body_size", "access_log", "error_log", "worker_processes", "events", "keepalive_timeout", "server_tokens"],
  dockerfile: ["FROM", "RUN", "CMD", "LABEL", "EXPOSE", "ENV", "ADD", "COPY", "ENTRYPOINT", "VOLUME", "USER", "WORKDIR", "ARG", "ONBUILD", "HEALTHCHECK", "SHELL", "AS"],
  makefile: ["all", "clean", "install", "build", "test", ".PHONY", "include", "ifdef", "ifndef", "endif", "export"],
  toml: ["true", "false"],
  markdown: ["true", "false"],
  xml: [],
  html: [],
  css: [],
  scss: [],
};

export function keywordsFor(id: EditorLanguageId): string[] {
  return KEYWORDS[id] || [];
}

/** 惰性加载语言支持；未知语言返回空扩展（纯文本）。 */
export async function loadLanguageExtension(info: EditorLanguageInfo): Promise<Extension> {
  switch (info.id) {
    case "shell": {
      const [{ StreamLanguage }, { shell }] = await Promise.all([
        import("@codemirror/language"),
        import("@codemirror/legacy-modes/mode/shell"),
      ]);
      return StreamLanguage.define(shell);
    }
    case "python": {
      const { python } = await import("@codemirror/lang-python");
      return python();
    }
    case "javascript": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript();
    }
    case "typescript": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: true });
    }
    case "jsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ jsx: true });
    }
    case "tsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ jsx: true, typescript: true });
    }
    case "json": {
      const [{ json, jsonParseLinter }, { linter, lintGutter }] = await Promise.all([
        import("@codemirror/lang-json"),
        import("@codemirror/lint"),
      ]);
      return [json(), lintGutter(), linter(jsonParseLinter(), { delay: 350 })];
    }
    case "yaml": {
      const { yaml } = await import("@codemirror/lang-yaml");
      return yaml();
    }
    case "markdown": {
      const { markdown } = await import("@codemirror/lang-markdown");
      return markdown();
    }
    case "html": {
      const { html } = await import("@codemirror/lang-html");
      return html();
    }
    case "css": {
      const { css } = await import("@codemirror/lang-css");
      return css();
    }
    case "scss": {
      const { sass } = await import("@codemirror/lang-sass");
      return sass({ indented: info.id === "scss" ? false : true });
    }
    case "sql": {
      const { sql } = await import("@codemirror/lang-sql");
      return sql();
    }
    case "xml": {
      const { xml } = await import("@codemirror/lang-xml");
      return xml();
    }
    case "go": {
      const { go } = await import("@codemirror/lang-go");
      return go();
    }
    case "cpp": {
      const { cpp } = await import("@codemirror/lang-cpp");
      return cpp();
    }
    case "java": {
      const { java } = await import("@codemirror/lang-java");
      return java();
    }
    case "php": {
      const { php } = await import("@codemirror/lang-php");
      return php();
    }
    case "ruby": {
      const [{ StreamLanguage }, { ruby }] = await Promise.all([
        import("@codemirror/language"),
        import("@codemirror/legacy-modes/mode/ruby"),
      ]);
      return StreamLanguage.define(ruby);
    }
    case "lua": {
      const [{ StreamLanguage }, { lua }] = await Promise.all([
        import("@codemirror/language"),
        import("@codemirror/legacy-modes/mode/lua"),
      ]);
      return StreamLanguage.define(lua);
    }
    case "rust": {
      const [{ StreamLanguage }, { rust }] = await Promise.all([
        import("@codemirror/language"),
        import("@codemirror/legacy-modes/mode/rust"),
      ]);
      return StreamLanguage.define(rust);
    }
    case "properties": {
      const [{ StreamLanguage }, { properties }] = await Promise.all([
        import("@codemirror/language"),
        import("@codemirror/legacy-modes/mode/properties"),
      ]);
      return StreamLanguage.define(properties);
    }
    case "toml": {
      const [{ StreamLanguage }, { toml }] = await Promise.all([
        import("@codemirror/language"),
        import("@codemirror/legacy-modes/mode/toml"),
      ]);
      return StreamLanguage.define(toml);
    }
    case "nginx": {
      const [{ StreamLanguage }, { nginx }] = await Promise.all([
        import("@codemirror/language"),
        import("@codemirror/legacy-modes/mode/nginx"),
      ]);
      return StreamLanguage.define(nginx);
    }
    case "dockerfile": {
      const [{ StreamLanguage }, { dockerFile }] = await Promise.all([
        import("@codemirror/language"),
        import("@codemirror/legacy-modes/mode/dockerfile"),
      ]);
      return StreamLanguage.define(dockerFile);
    }
    case "makefile":
      // Makefile 使用关键字补全 + 纯文本；不套用易误高亮的 cmake 模式。
      return [];
    case "powershell": {
      const [{ StreamLanguage }, { powerShell }] = await Promise.all([
        import("@codemirror/language"),
        import("@codemirror/legacy-modes/mode/powershell"),
      ]);
      return StreamLanguage.define(powerShell);
    }
    case "perl": {
      const [{ StreamLanguage }, { perl }] = await Promise.all([
        import("@codemirror/language"),
        import("@codemirror/legacy-modes/mode/perl"),
      ]);
      return StreamLanguage.define(perl);
    }
    default:
      return [];
  }
}
