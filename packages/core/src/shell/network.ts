export * as ShellNetwork from "./network.js"

import { realpath } from "node:fs/promises"
import { Effect } from "effect"

// Shell commands are asked about when they may make a network request; nothing else is this module's concern.
// A request is recognized by what the command line shows: a network tool, a subcommand that downloads, inline code
// that opens a connection, or a remote address. A script file that connects on its own does not show on the line.

// ---------------------------------------------------------------------------------------------------------------
// Words

/** A command's words as the shell joins them: `'s/a/'b` is one word. Quotes are kept; see `plain`. */
function words(text: string) {
  return [...text.matchAll(/(?:'[^']*'|"[^"]*"|[^\s'"])+/g)].map((match) => match[0])
}

const plain = (word: string) => word.replace(/["'`^]/g, "")

/** The program a word names, lowercase and without directory or extension, also with Bash escapes removed. */
function names(word: string) {
  const text = plain(word).toLowerCase()
  return [text, text.replaceAll("\\", "")].map((item) =>
    (item.split(/[\\/]/).pop() ?? "").replace(/\.(?:exe|cmd|bat|com|ps1)$/, ""),
  )
}

const named = (word: string | undefined, set: ReadonlySet<string>) =>
  word !== undefined && names(word).some((name) => set.has(name))

const set = (text: string) => new Set(text.trim().split(/\s+/))

/** Splits on `|`, `;`, `&`, newlines and brackets outside quotes, which is where a command can start. */
function segments(text: string) {
  const found: string[] = []
  let begin = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char === "'" || char === '"') {
      const end = text.indexOf(char, index + 1)
      index = end < 0 ? text.length : end
    } else if ("|;&\n(){}`".includes(char)) {
      found.push(text.slice(begin, index))
      begin = index + 1
    }
  }
  return [...found, text.slice(begin)].map((item) => item.replace(/^\s*\$\s*$/, "")).filter((item) => item.trim())
}

// ---------------------------------------------------------------------------------------------------------------
// Addresses

const loopbackHost = /^(?:localhost|127(?:\.\d{1,3}){3}|::1|0\.0\.0\.0|\.)$/i

const hostOf = (value: string) => value.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "")

/** The host a URL argument names, `""` for a local `file:` URL, or undefined when it is not a URL. */
function urlHost(word: string) {
  const text = plain(word).replace(/^-{1,2}[\w-]+[=:]/, "")
  if (!/^[a-z][\w+.-]*:\/\//i.test(text)) return undefined
  const url = URL.parse(text)
  if (!url) return "?"
  return hostOf(url.hostname)
}

// Names that end in a file extension are files, not hosts: `-o out.json`.
const fileExtension =
  /\.(?:json|txt|html?|xml|js|mjs|cjs|ts|tsx|jsx|md|log|csv|zip|tar|gz|tgz|bz2|xz|7z|png|jpe?g|gif|svg|pdf|out|bin|exe|dll|sh|ps1|py|rb|go|rs|java|class|jar|war|yaml|yml|toml|ini|conf|cfg|lock|sql|db|env|bak|tmp)$/i

/** The host a bare `host`, `host:port`, `user@host` or `host/path` argument names. */
function bareHost(word: string) {
  const text = plain(word)
  const match = text.match(
    /^(?:[\w.-]+@)?(localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:]+\]|(?:[a-z\d-]+\.)+[a-z][a-z\d-]+)(?::\d+)?(?:\/\S*)?$/i,
  )
  if (!match || fileExtension.test(text)) return undefined
  return hostOf(match[1])
}

/** Whether every address among the words is this machine, and there is at least one. */
function loopbackOnly(args: readonly string[]) {
  let local = 0
  for (const word of args) {
    const host = urlHost(word) ?? (plain(word).startsWith("-") ? undefined : bareHost(word))
    if (host === undefined) continue
    if (!loopbackHost.test(host)) return false
    local++
  }
  return local > 0
}

/** Whether a URL among the words names another machine. */
const remoteURL = (args: readonly string[]) =>
  args.some((word) => {
    const host = urlHost(word)
    return host !== undefined && host !== "" && !loopbackHost.test(host)
  })

// `\\host\share`, `//host/share`, `\\?\UNC\host`, also behind a PowerShell provider prefix. `\\?\C:` and `\\.\pipe`
// stay on this machine.
const share = /(?:^|[\s"'=(,;|<>&]|::)(?:\\{2,}|\/{2,})(?:\?[\\/]+unc[\\/]+)?(?![?.][\\/])[\w$.-]+[\\/]/i
// Bash and gawk sockets spelled as paths.
const socketPath = /\/dev\/(?:tcp|udp)\/|\/inet[46]?\/(?:tcp|udp)\//i

// `allowed-hosts.txt` lists the remote hosts outbound requests may reach; its 8.3 name is `ALLOWE~1.TXT`.
const allowlistPath = /allowed-hosts|allowe~\d|\.config[\\/]+opencodefork(?![\w.-])/i

/** Whether the text names the network allowlist or the directory that holds it. */
export function allowlist(text: string) {
  return allowlistPath.test(text.replace(/["'^`]/g, ""))
}

// ---------------------------------------------------------------------------------------------------------------
// Programs

// Tools whose purpose is a connection. Pointed only at this machine, they stay here.
const connects = set(`
  curl wget wget2 aria2c axel http https xh curlie lwp-request lynx w3m links elinks yt-dlp youtube-dl gallery-dl
  ssh scp sftp ssh-copy-id ssh-keyscan mosh autossh sshpass telnet ftp tftp lftp smbclient finger
  nc ncat netcat socat ping ping6 tracert traceroute tracepath pathping mtr nslookup dig host drill whois nmap masscan
  iperf iperf3 sshfs
  invoke-webrequest iwr invoke-restmethod irm start-bitstransfer test-connection test-netconnection tnc
  resolve-dnsname
`)

// Tools that always reach another machine: cloud and service CLIs, remoting, package galleries.
const remote = set(`
  speedtest bitsadmin mshta nltest mstsc npx pnpx bunx uvx pipx
  gh hub glab aws az azd gcloud gsutil bq kubectl helm oc eksctl minikube pulumi heroku vercel netlify
  firebase fly flyctl ngrok cloudflared wrangler supabase doctl serverless sam cdk
  send-mailmessage new-pssession enter-pssession connect-pssession receive-pssession new-cimsession
  install-module install-package install-script install-psresource find-module find-package find-script
  find-command find-dscresource find-rolecapability find-psresource save-module save-package save-script
  save-psresource update-module update-script update-psresource update-help save-help register-psrepository
  publish-module publish-script publish-psresource
`)

// Programs that run what follows them: `xargs curl`, `timeout 5 curl`, `Start-Process curl`.
const wrappers = set(`
  sudo doas env nohup time timeout nice ionice xargs watch exec command builtin stdbuf strace ltrace setsid unbuffer
  runas start start-process call wsl busybox parallel forfiles conhost schtasks at & .
`)

// Git subcommands known to stay on this machine. Others may be an alias, which can run any shell command, or a
// `git-*` program.
const gitLocal = set(`
  add am annotate apply bisect blame branch bundle cat-file check-attr check-ignore checkout cherry cherry-pick clean
  column commit commit-tree config count-objects describe diff diff-files diff-index diff-tree difftool
  for-each-ref format-patch fsck gc grep hash-object help init log ls-files ls-tree mailinfo mailsplit merge
  merge-base merge-file mergetool mv name-rev notes pack-refs prune range-diff read-tree reflog repack replace rerere
  reset restore rev-list rev-parse revert rm shortlog show show-branch show-ref sparse-checkout stash status
  stripspace switch symbolic-ref tag update-index update-ref var verify-commit verify-pack verify-tag version
  whatchanged worktree write-tree remote archive maintenance
`)

// Tools that print or search text: a URL in their arguments is text, not an address they open.
const textual = set(`
  grep egrep fgrep rg ag ack findstr select-string sls echo printf write-output write-host write-error write-warning
  write-verbose sed awk gawk jq yq sort cat type get-content gc head tail less more wc cut tr uniq diff git
`)

// Inline code that opens a connection, in the languages a command line can carry.
const codeNetwork =
  /urllib|\brequests\b|net\/https?\b|faraday|rest-client|httparty|http\.client|httpx|aiohttp|\bsocket\b|ftplib|smtplib|poplib|imaplib|telnetlib|paramiko|xmlrpc|webbrowser|\bfetch\s*\(|axios|XMLHttpRequest|WebSocket|\bhttps?\.(?:get|request)\b|\bnet\.(?:connect|createConnection|Socket)\b|\bdgram\b|undici|node-fetch|Net::HTTP|open-uri|URI\.open|LWP|IO::Socket|HTTP::Tiny|curl_init|file_get_contents\s*\(\s*['"]?(?:https?|ftp):|fsockopen|stream_socket_client|Invoke-WebRequest|Invoke-RestMethod|\biwr\b|\birm\b|Net\.WebClient|System\.Net\b|WebRequest|WebClient|HttpClient|TcpClient|UdpClient|Net\.Sockets|\bDns\]|DownloadString|DownloadFile|DownloadData|UploadString|UploadFile|UploadData|Msxml2|WinHttp|XMLHTTP|InternetExplorer\.Application|BitsTransfer|java\.net|URLConnection|reqwest|TcpStream|UdpSocket/i

/** Whether a URL anywhere in the text, such as inside a string in code, names another machine. */
const embeddedURL = (text: string) =>
  [...text.matchAll(/[a-z][\w+.-]*:\/\/(?:[^\s'"@/]*@)?(\[[^\]]*\]|[^\s'"/:?#)\]\\]+)/gi)].some(
    (match) => !/^file$/i.test(match[0].split(":")[0]) && !loopbackHost.test(hostOf(match[1])),
  )

/** Whether inline code, or a remote address in it, may connect. */
const code = (text: string) => codeNetwork.test(text) || share.test(text) || socketPath.test(text) || embeddedURL(text)

/** The arguments that are not options. */
const operands = (args: readonly string[]) => args.filter((word) => !plain(word).startsWith("-"))

const has = (args: readonly string[], pattern: RegExp) => args.some((word) => pattern.test(plain(word)))

/** Subcommands checked against a set: the first two operands, which allows for an option value before it. */
const sub = (args: readonly string[], list: ReadonlySet<string>) =>
  operands(args)
    .slice(0, 2)
    .some((word) => list.has(plain(word).toLowerCase()))

const npmNetwork = set(`
  install i in ins inst insta instal isnt isnta isntal isntall add ci clean-install ic install-clean isntall-clean
  install-test it install-ci-test cit update up upgrade udpate publish unpublish deprecate dist-tag owner access team
  org token login adduser add-user logout whoami ping search s se find view v info show outdated audit doctor exec x
  create init innit star stars unstar hook profile docs home bugs repo dedupe ddp link ln
`)
const yarnNetwork = set(`
  add install upgrade up upgrade-interactive dlx publish info npm login logout create init global import outdated audit
  set plugin
`)
const pnpmNetwork = set(`
  install i add update up upgrade dlx create publish outdated audit fetch env self-update it install-test link ln
  import
`)
const bunNetwork = set("install i add a update upgrade x create c publish outdated audit link")
const pipNetwork = set("install download wheel index search")
const poetryNetwork = set("install add update lock search publish self")
const cargoNetwork = set("install update fetch add search publish login owner yank vendor generate-lockfile info")
const cargoBuild = set("build b check c run r test t bench doc d clippy tree metadata package")
const goBuild = set("build run test vet list work")
const dotnetBuild = set("build run test publish pack watch msbuild")
const gemNetwork = set("install update fetch push sources search outdated")
const bundleNetwork = set("install update add outdated lock cache package")
const composerNetwork = set(`
  install i update u upgrade require r create-project self-update selfupdate outdated search diagnose global
`)
const brewNetwork = set("install update upgrade fetch tap search info reinstall bundle outdated")
const systemNetwork = set("install update upgrade dist-upgrade full-upgrade download source add fetch refresh reinstall")
const wingetNetwork = set("install upgrade update search source download find show add")
const versionNetwork = set("install update upgrade add self-update self")
const svnLocal = set(`
  status st add revert resolve resolved cleanup info diff di help changelist cl delete del remove rm move mv copy cp
  mkdir propset ps propget pg proplist pl
`)

/** Git's subcommand, after global options and their values. */
function gitSubcommand(args: readonly string[]) {
  for (let index = 0; index < args.length; index++) {
    const word = plain(args[index])
    if (/^-(?:C|c)$|^--(?:git-dir|work-tree|namespace|config-env|exec-path)$/.test(word)) {
      index++
      continue
    }
    if (word.startsWith("-")) continue
    return { name: word.toLowerCase(), rest: args.slice(index + 1).map(plain) }
  }
  return undefined
}

const gitNetwork = set("clone fetch pull push ls-remote submodule lfs svn p4 send-email request-pull fetch-pack send-pack")

/** What a program does with its arguments, for the programs whose subcommands decide whether they connect. */
const programs: Record<string, (args: readonly string[], text: string) => boolean> = {
  git: (args) => {
    const found = gitSubcommand(args)
    if (!found) return false
    if (gitNetwork.has(found.name) || !gitLocal.has(found.name)) return true
    if (found.name === "remote") return found.rest.some((word) => /^(?:update|show|prune|set-head)$/.test(word))
    if (found.name === "archive") return found.rest.some((word) => word.startsWith("--remote"))
    // Other subcommands stay local, also with a URL: `git remote add origin https://…` only records it.
    return found.name === "maintenance" && found.rest.some((word) => word.includes("prefetch"))
  },
  terraform: (args) => !sub(args, set("fmt validate version graph -version --version")),
  mount: (args) =>
    has(args, /^(?:nfs\d?|cifs|smb\w*|sshfs|fuse\.sshfs|9p|davfs|ftpfs|curlftpfs|glusterfs|ceph)$/i) ||
    args.some((word) => /^[^/\\:\s-][^/\\:\s]*:\//.test(plain(word))),
  npm: (args) => sub(args, npmNetwork),
  yarn: (args) => operands(args).length === 0 || sub(args, yarnNetwork),
  pnpm: (args) => sub(args, pnpmNetwork),
  bun: (args) => sub(args, bunNetwork) || inline(args, /^-(?:e|-eval|p|-print)$/),
  pip: (args) => sub(args, pipNetwork),
  uv: (args) => {
    const [first, second] = operands(args).map((word) => plain(word).toLowerCase())
    if (first === undefined) return false
    if (first === "pip") return !["list", "show", "freeze", "uninstall", "check", "tree"].includes(second ?? "")
    return !["help", "version", "cache"].includes(first)
  },
  poetry: (args) => sub(args, poetryNetwork) || (sub(args, set("show")) && has(args, /^-(?:o|l|-outdated|-latest)$/)),
  conda: (args) => sub(args, set("install create update upgrade search")) || has(args, /^(?:create|update)$/),
  cargo: (args, text) =>
    sub(args, cargoNetwork) ||
    (sub(args, cargoBuild) && !has(args, /^--(?:offline|frozen)$/) && !/CARGO_NET_OFFLINE=(?:true|1)/i.test(text)),
  go: (args, text) => {
    const [first, second] = operands(args).map((word) => plain(word).toLowerCase())
    if (first === "get" || first === "install") return true
    if (first === "mod") return !["edit", "init"].includes(second ?? "")
    if (!goBuild.has(first ?? "")) return false
    return !/-mod=vendor|GOPROXY=off|GOFLAGS=\S*-mod=vendor/.test(text)
  },
  dotnet: (args) => {
    const [first, second] = operands(args).map((word) => plain(word).toLowerCase())
    if (["restore", "add", "tool", "workload", "nuget"].includes(first ?? "")) return true
    if (first === "new") return ["install", "update", "search", "uninstall"].includes(second ?? "")
    if (first === "list") return has(args, /^--(?:outdated|vulnerable|deprecated)$/)
    return dotnetBuild.has(first ?? "") && !has(args, /^--no-restore$/)
  },
  mvn: (args) => !has(args, /^-(?:o|-offline)$/) && !args.every((word) => /^-(?:v|-version|h|-help)$/.test(plain(word))),
  docker: (args) => {
    const [first, second] = operands(args).map((word) => plain(word).toLowerCase())
    if (["pull", "push", "login", "search"].includes(first ?? "")) return true
    const pulls =
      ["run", "create", "build", "buildx"].includes(first ?? "") ||
      (first === "compose" && ["up", "pull", "build", "create", "run", "push"].includes(second ?? ""))
    return pulls && !/--pull[= ]never/.test(args.map(plain).join(" "))
  },
  gem: (args) => sub(args, gemNetwork),
  bundle: (args) => operands(args).length === 0 || sub(args, bundleNetwork),
  composer: (args) => sub(args, composerNetwork),
  brew: (args) => sub(args, brewNetwork),
  apt: (args) => sub(args, systemNetwork),
  pacman: (args) => has(args, /^-[A-Za-z]*[SU]/),
  winget: (args) => sub(args, wingetNetwork),
  nvm: (args) => sub(args, versionNetwork),
  corepack: (args) => sub(args, set("prepare use install up pack")),
  deno: (args) => {
    const first = plain(operands(args)[0] ?? "").toLowerCase()
    if (["install", "cache", "add", "upgrade", "compile", "jupyter", "outdated", "publish"].includes(first)) return true
    if (first === "eval") return code(args.slice(1).join(" "))
    return has(args, /^-(?:A|-allow-all|-allow-net(?:=.*)?|-allow-import(?:=.*)?)$/)
  },
  hg: (args) => sub(args, set("pull push clone in incoming out outgoing fetch")),
  svn: (args) => !sub(args, svnLocal),
  rsync: (args) =>
    args.some((word) => {
      const text = plain(word)
      return !text.startsWith("-") && (/::|^rsync:/i.test(text) || (/^[^/\\]+:/.test(text) && !/^[a-z]:[\\/]/i.test(text)))
    }),
  openssl: (args) => sub(args, set("s_client s_server s_time ocsp")),
  net: (args) => sub(args, set("use view time session send")),
  certutil: (args) => has(args, /^[-/](?:urlcache|verifyctl|ping|syncwithwu|url)$/i),
  w32tm: (args) => has(args, /^\/resync$/i),
}
for (const [alias, name] of [
  ["pip3", "pip"], ["mvnw", "mvn"], ["mvnd", "mvn"], ["gradle", "mvn"], ["gradlew", "mvn"], ["podman", "docker"],
  ["nerdctl", "docker"], ["bundler", "bundle"], ["mamba", "conda"], ["micromamba", "conda"], ["apt-get", "apt"],
  ["aptitude", "apt"], ["yum", "apt"], ["dnf", "apt"], ["zypper", "apt"], ["apk", "apt"], ["port", "apt"],
  ["pkg", "apt"], ["snap", "apt"], ["flatpak", "apt"], ["emerge", "apt"], ["yay", "pacman"], ["paru", "pacman"],
  ["choco", "winget"], ["scoop", "winget"], ["fnm", "nvm"], ["volta", "nvm"], ["rustup", "nvm"], ["sdk", "nvm"],
  ["asdf", "nvm"], ["mise", "nvm"], ["proto", "nvm"], ["tofu", "terraform"],
] as const)
  programs[alias] = programs[name]

/** Inline code given with an option that the pattern matches; other options count too, such as `-MLWP::Simple`. */
function inline(args: readonly string[], option: RegExp) {
  return args.some((word) => option.test(plain(word))) && code(args.join(" "))
}

// Interpreters and the options that take inline code.
const shells = set("bash sh zsh dash ksh mksh fish ash")
const pythons = set("python python3 python2 py pypy pypy3 pythonw")
const pythonModules = set(`
  pip pip3 http.server http smtpd smtplib ftplib urllib urllib.request webbrowser twine pipx uv poetry
`)
const inlineCode: Record<string, RegExp> = {
  node: /^-(?:e|-eval|p|-print)$/,
  nodejs: /^-(?:e|-eval|p|-print)$/,
  ruby: /^-e$/,
  perl: /^-[a-zA-Z]*[eE]$/,
  php: /^-r$/,
  rscript: /^-e$/,
  lua: /^-e$/,
  osascript: /^-e$/,
}

// PowerShell parameters that name another machine.
const remoteParameter =
  /^-(?:comp\w*|cn|sess\w*|tosess\w*|fromsess\w*|hostn\w*|connectionu\w*|uri|server|proxy\w*|smtps\w*|vmn\w*)(?::(.*))?$/i

/** Whether shell code may make a network request. */
function shellCode(text: string, piped: boolean, depth: number): boolean {
  if (share.test(text) || socketPath.test(text) || allowlist(text)) return true
  return segments(text).some((segment) => network(words(segment), piped, depth + 1))
}

/** Whether a command, as words, may make a network request. `piped` says whether it may read code from stdin. */
function network(all: readonly string[], piped: boolean, depth: number): boolean {
  // Deeper than any real command nests: something is hiding what runs.
  if (depth > 6) return true
  let index = 0
  while (index < all.length && /^[A-Za-z_]\w*=/.test(plain(all[index]))) index++
  if (index >= all.length) return false
  const head = all[index]
  const args = all.slice(index + 1)
  const name = names(head).find((item) => item) ?? ""
  const text = all.join(" ")

  // A URL as the program opens it: `start https://…`.
  if (remoteURL([head])) return true
  // A program named by a variable or a substitution is not known: `$c a.test`, `${c} a.test`. `$_ -like …` and
  // `$x = …` are PowerShell expressions.
  if (
    /^\$\{?\w+\}?$/.test(plain(head)) &&
    args.length > 0 &&
    !/^(?:-[a-z]+|[=+\-*/%]?=|\.\.)$/i.test(plain(args[0]))
  )
    return true
  // A quoted argument with spaces may be a command line a program runs: `forfiles /c "cmd /c curl …"`,
  // `ssh -o ProxyCommand='nc host 22'`.
  const quotedCode = () =>
    args.some(
      (word) => /["'][^"']*\s/.test(word) && shellCode(plain(word).replace(/^-*[\w.-]+=/, ""), piped, depth),
    )
  if (named(head, wrappers))
    // Any later word may be the program the wrapper runs.
    return quotedCode() || args.some((_, start) => network(args.slice(start), piped, depth + 1))
  if (named(head, connects))
    // `curl -K file` and `wget -i file` read their addresses from a file; SSH can hop through another host or run a
    // command that connects.
    return (
      has(args, /^(?:-K|--config|-i|--input-file|-:|--next|-J)$/) ||
      /proxy\s*(?:command|jump)|localcommand/i.test(text) ||
      quotedCode() ||
      !loopbackOnly(args)
    )
  // `Set-Alias c curl` makes `c` run curl.
  if (named(head, set("set-alias new-alias sal nal")))
    return operands(args).some((word, at, list) => at > 0 && network(list.slice(at), piped, depth + 1))
  if (named(head, remote)) return true
  for (const item of names(head))
    if (Object.hasOwn(programs, item)) return programs[item](args, text) || (item !== "git" && remoteURL(args))

  // Dynamic code: what it runs only shows when it is a plain string.
  if (named(head, set("iex invoke-expression eval"))) {
    const body = args.map(plain).join(" ")
    return /\$|`/.test(args.join(" ")) || shellCode(body, piped, depth)
  }
  if (named(head, shells)) {
    const index = args.findIndex((word) => /^-[a-z]*c[a-z]*$/i.test(plain(word)))
    if (index >= 0) return shellCode(plain(args[index + 1] ?? ""), piped, depth) || remoteURL(args)
    return (operands(args).length === 0 && piped) || remoteURL(args)
  }
  if (named(head, set("cmd"))) {
    const index = args.findIndex((word) => /^\/[ck]$/i.test(plain(word)))
    if (index >= 0) return shellCode(args.slice(index + 1).map(plain).join(" "), piped, depth)
    return piped
  }
  if (named(head, set("pwsh powershell powershell_ise"))) {
    if (has(args, /^-(?:e|ec|enc\w*)$/i)) return true
    const index = args.findIndex((word) => /^-(?:c|com\w*)$/i.test(plain(word)))
    if (index >= 0) return shellCode(args.slice(index + 1).map(plain).join(" "), piped, depth)
    if (has(args, /^-(?:f|file)$/i)) return remoteURL(args)
    const positional = operands(args)
    if (positional.length === 0) return piped
    if (name === "pwsh" && /\.ps1$/i.test(plain(positional[0]))) return remoteURL(args)
    return shellCode(positional.map(plain).join(" "), piped, depth)
  }
  if (named(head, pythons)) {
    const index = args.findIndex((word) => /^-[a-zA-Z]*[cm]$/.test(plain(word)))
    if (index >= 0 && plain(args[index]).endsWith("c")) return code(args.slice(index + 1).join(" "))
    if (index >= 0) {
      const module = plain(args[index + 1] ?? "").toLowerCase()
      if (module === "pip" || module === "pip3") return programs.pip(args.slice(index + 2), text)
      if (module === "venv") return has(args, /^--upgrade-deps$/)
      return pythonModules.has(module) || remoteURL(args)
    }
    const first = operands(args)[0]
    return ((first === undefined || plain(first) === "-") && piped) || remoteURL(args)
  }
  for (const item of names(head)) {
    const option = inlineCode[item]
    if (!option) continue
    if (inline(args, option)) return true
    const first = operands(args)[0]
    return ((first === undefined || plain(first) === "-") && piped) || remoteURL(args)
  }
  if (named(head, set("find"))) {
    for (let start = 0; start < args.length; start++) {
      if (!/^-(?:exec|execdir|ok|okdir)$/.test(plain(args[start]))) continue
      const end = args.findIndex((word, at) => at > start && /^(?:;|\\;|\+)$/.test(plain(word)))
      if (network(args.slice(start + 1, end < 0 ? undefined : end), piped, depth + 1)) return true
    }
    return false
  }

  // PowerShell expressions and .NET or COM objects: `[Net.WebClient]::new()`, `$wc.DownloadString(...)`.
  if (/^[[$(]/.test(plain(head)) || named(head, set("new-object add-type"))) return code(text)
  // A cmdlet pointed at another machine: `-ComputerName`, `-Session`, `-Uri`.
  if (/^[a-z]+-[a-z]+$/i.test(name))
    for (let at = 0; at < args.length; at++) {
      const match = plain(args[at]).match(remoteParameter)
      if (!match) continue
      const value = plain(match[1] ?? args[at + 1] ?? "")
      if (!loopbackHost.test(hostOf(value)) && !/^\$env:computername$/i.test(value) && !loopbackOnly([value]))
        return true
    }
  if (named(head, textual)) return false
  // Any other program given a remote address may open it: `Start-Process https://…`, `java -jar x.jar https://…`.
  return remoteURL(args)
}

// ---------------------------------------------------------------------------------------------------------------
// Entry points

/** Whether the command line, apart from what its commands do, reaches another machine or the allowlist. */
const addresses = (command: string) =>
  share.test(command) || socketPath.test(command) || allowlist(command) || substitutedHead.test(command)

// A command whose program is the output of another: `$(echo curl) a.test`, `` `echo curl` a.test ``.
const substitutedHead = /(?:^|[;&|\n])\s*(?:\$\(|`)[^\n]*?[)`]\s*\S/

/** Whether a command the scanner read may make a network request. `parts` are its commands, nested ones included. */
export function possible(command: string, parts: readonly string[]) {
  if (addresses(command)) return true
  const piped = /[|<]/.test(command)
  return [...parts, ...segments(command)].some((part) => network(words(part), piped, 0))
}

/** Whether a command the scanner could not read may make a network request, judged from its text. */
export function opaque(command: string) {
  return shellCode(command, /[|<]/.test(command), 0)
}

const gitPath = /(?:^|[\\/\s=>:,])(?:\.git|git~\d+)(?![\w-])|\.gitconfig|[\\/]git[\\/]config/i

/** Whether the text names a repository's `.git` or a Git config file, also when quotes or escapes split the name. */
export function gitInternal(text: string) {
  const unquoted = text.replace(/["'^]/g, "")
  return gitPath.test(unquoted) || gitPath.test(unquoted.replaceAll("\\", ""))
}

/**
 * Windows drive letters the text names: `z:\`, `Z:file`, and the `/z/`, `/mnt/z/` and `/cygdrive/z/` spellings.
 * A letter next to `%` is a format placeholder such as `%h:%s`, not a drive.
 */
function drives(text: string) {
  return new Set(
    [
      ...text.matchAll(/(?:^|[^a-z0-9%])([a-z]):(?!%)/gi),
      ...text.matchAll(/(?:^|[\s"'=>])\/(?:mnt\/|cygdrive\/)?([a-z])(?=[\\/\s"']|$)/gi),
    ].map((match) => match[1].toLowerCase()),
  )
}

// A mapped network drive resolves to its share. One that cannot be resolved counts as one.
const remoteDrive = (letter: string) =>
  Effect.promise(() =>
    realpath(`${letter}:\\`).then(
      (real) => !real.toLowerCase().startsWith(`${letter}:`),
      () => true,
    ),
  )

/** Whether the text names a Windows network share or a mapped network drive. */
export const networkPath = Effect.fnUntraced(function* (
  text: string,
  platform: NodeJS.Platform = process.platform,
  remote: (letter: string) => Effect.Effect<boolean> = remoteDrive,
) {
  if (platform !== "win32") return false
  if (/^[\\/]{2}/.test(text)) return true
  for (const letter of drives(text)) if (yield* remote(letter)) return true
  return false
})

export const message = "This command may use the network. 此命令可能联网，请确认后再允许。"

/** Why a file request must reach the user: what it changes could run programs, or it is on another machine. */
export const fileRequest = Effect.fnUntraced(function* (action: string, resources: readonly string[]) {
  if (action === "edit" && resources.some(gitInternal))
    return "This changes Git's own files, which can make Git run programs. 此操作会修改 Git 内部文件，可能让 Git 运行其他程序，请确认。"
  if (action === "edit" && resources.some(allowlist))
    return "This changes the list of hosts OpenCodeFork may reach. 此操作会修改 OpenCodeFork 的联网白名单，请确认。"
  if (action !== "edit" && action !== "external_directory") return undefined
  for (const resource of resources)
    if (yield* networkPath(resource)) return "This path is on a network drive or share. 此路径位于网络盘或网络共享，请确认。"
  return undefined
})

/** Whether a permission request must reach the user whatever rules, saved approvals or hooks say. */
export function flagged(metadata: Readonly<Record<string, unknown>> | undefined) {
  return metadata?.network === true
}
