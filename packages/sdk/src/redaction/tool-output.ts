import type { Span } from './detector.ts';

/**
 * Secret shapes that tool output in a captured session carries and the gitleaks rules miss
 * (DEV-14127): a password given to `sshpass -p`, to a password flag (`--password`, `--pw`), to
 * mysql's `-p`, `docker login -p`, `redis-cli -a`, `htpasswd -b`, openssl's `pass:`, samba's
 * `-U user%password` or `chpasswd`; a password in an assignment or a sentence (`password: ...`,
 * `pw=...`, `Passwort: ...`, `the password for root is ...`, `new password ...`, `use ... as the
 * password`, `log in with admin / ...`, `creds are admin:...`, a `| Password | ... |` table row,
 * `Password - ...`, the value on the line after `Password:`), whatever its entropy; a cookie in a
 * `Cookie:` or `Set-Cookie:` header or in curl's `--cookie` and `-b`; and a long unnamed run of hex
 * or base64 characters that looks machine-made.
 *
 * And (DEV-17752): those commands across a line continuation and after global options (`docker -H
 * ... login`), `az login -p`, curl's `-u user:...`, `sudo -S` fed by `echo` or `<<<`, the password
 * flags of the ldap tools, sqlcmd, mongo and ssh-keygen, `net user`, a `.pgpass` line, a redis
 * `AUTH` line and a short `Authorization: Basic` value; a table's password column; and a prompt kept
 * as a note (`password for root: ...`), `the pw is ...`, `admin password ...` and `parola este ...`.
 *
 * And (DEV-17895): a password fed on stdin (`sudo --stdin`, a sudo here-document, `--password-stdin`
 * and `passwd --stdin` fed by echo, `<<<` or a here-document, `echo -e "...\n..." | passwd`); a
 * `Pwd` or `Password (...)` column and a table with no outer pipes; a prompt with a quoted user or
 * ssh's `passphrase for key '...'`, `pw` and `pwd` before `for`, `admin pw ...`, `passwords: ...` and
 * `the passwords are ... and ...`; German `lautet` and up to four words between a name in another
 * language and its verb (`parola pentru root este ...`); ipmitool's, zip's and unzip's `-P`, 7-Zip's
 * `-p...`, FreeRDP's `/p:`, `net use`'s password after or before `/user:<user>`, httpie's
 * `-a user:...`, openssl's `-k` and `passwd`, `rabbitmqctl add_user` and `change_password`,
 * ldappasswd's `-s` and `-a`, an inline redis `AUTH`; and SQL's `IDENTIFIED BY '...'`, PowerShell's
 * `ConvertTo-SecureString '...' -AsPlainText` (also piped in) and an expect script's `send` after a
 * password prompt. Two more the retest's probe found: a login pair (`root / ...`, `root:...`) in a
 * cell under a `Credentials` or `Creds` column or after such a row label, and `password set: ...`
 * (also `changed:`, `reset:`, `updated:`), where a date or a time stays.
 *
 * And (DEV-34294), from the capture script that One Brain's own command takes over from: `sshpass
 * -vp`, the password in a URL (`redis://:...@cache`, also in a URL inside another one), a bearer
 * token, a password that code compares with or gives a typed variable (`password == "..."`,
 * `password: str = "..."`), a year in brackets after a word (`password=Summer(...)`), a password
 * that starts with a `$` and is no variable's name, and one after a name that was itself read as a
 * value (`the password is password was ...`). Sentences, and more of what the check of these found,
 * are in statements.ts.
 *
 * redact runs these only when asked to (`toolOutput`), as for a source: in a person's file or
 * memory a long hex run is as likely an id or a checksum someone wants to keep, and a session is
 * where commands, their output and pasted configs end up.
 *
 * What stays: the value of a password name that is a reference or a placeholder (`$VAR`,
 * `${VAR}`, `<password>`, `{{ x }}`, `%(x)s`, `****`), code (`password: string`,
 * `password=os.environ["PW"]`, `password: z.string().min(8)`), a URL, and words (`password is
 * required`): a value of letters alone whose runs of one case average three letters or more
 * reads as words or an identifier and is kept, as gitleaks keeps one. So a password of lower-case
 * letters alone stays, and one of mixed-case letters alone goes only when it switches case about
 * every two letters (four in five random ones); a value with a digit or a symbol goes. After a
 * short name (`pw`, `pwd`, `pass`), in a login pair and in a table cell, a number, a path and a
 * file name stay too (`pass: 48`, `pwd: /srv/app-2`, `PASS: app.e2e.ts`). After a name in another
 * language and its verb, a bare word in that language's letters stays (`parola e greșită`). A git commit or object
 * hash (40 lowercase hex characters), a UUID, a date, a URL and the plain parts of a path stay, as
 * in the prompt log's masker (ken-plugins hooks/agent_log/mask.py), whose test for a machine-made
 * string this ports.
 *
 * Every search here is linear: each name or command is followed by bounded gaps, and a run is
 * found once from its start. A long run is found by a scan, not a regex: V8's regex engine runs out
 * of stack on a run of a few million characters (a source of one 8 MB token).
 */
export function findToolOutputSecrets(text: string): Span[] {
  const spans: Span[] = [];
  const add = (start: number, end: number, rule: string) => {
    if (start < end && !inMask(text, start, end)) spans.push({ start, end, kind: 'secret', rule });
  };
  if (PASSWORD_WORDS.test(text)) {
    for (const m of text.matchAll(SSHPASS)) addValue(m, 1, 'sshpass-password', add, password);
    for (const m of text.matchAll(MYSQL)) addValue(m, 1, 'mysql-password', add, password);
    for (const m of text.matchAll(LOGIN_FLAG)) addValue(m, 1, 'login-password', add, password);
    for (const m of text.matchAll(PASS_ARGUMENT)) addValue(m, 1, 'pass-argument', add, password);
    for (const m of text.matchAll(SAMBA_USER)) addValue(m, 1, 'samba-password', add, password);
    for (const m of text.matchAll(CHPASSWD)) addValue(m, 1, 'chpasswd-password', add, password);
    for (const m of text.matchAll(HTPASSWD)) htpasswd(m, add);
    for (const m of text.matchAll(PASSWORD_FLAG)) {
      const name = m[1] ?? '';
      if (plainFlag(name)) continue;
      addValue(m, 2, 'password-flag', add, /pwd?$/i.test(name) ? shortPassword : wordyPassword);
    }
    for (const m of withInner(text, PASSWORD_NAMED, 2)) {
      if (!NOT_A_PASSWORD_NAME.test(m[1] ?? '')) {
        addValue(m, 2, 'password-statement', add, wordyPassword);
      }
    }
    for (const m of text.matchAll(PASSWORD_TYPED)) {
      const keep = /^pwd?$|^pass$/i.test(m[1] ?? '') ? shortPassword : wordyPassword;
      if (!NOT_A_PASSWORD_NAME.test(m[2] ?? '')) addValue(m, 3, 'password-statement', add, keep);
    }
    for (const m of text.matchAll(PASSWORD_YEAR)) {
      if (!SIZED_TYPE.test(m[1] ?? '')) addValue(m, 1, 'password-statement', add, password);
    }
    for (const m of text.matchAll(PASSWORD_SHORT)) {
      const name = m[1] ?? '';
      const keep = name === 'PASS' ? passedTest : /^pass$/i.test(name) ? passValue : shortPassword;
      addValue(m, 2, 'password-statement', add, keep);
    }
    for (const m of text.matchAll(PASSWORD_LATER)) {
      addValue(m, 1, 'password-statement', add, wordyPassword);
    }
    for (const m of text.matchAll(NEW_PASSWORD)) {
      addValue(m, 1, 'password-statement', add, wordyPassword);
    }
    for (const m of text.matchAll(USE_AS_PASSWORD)) {
      addValue(m, 1, 'password-statement', add, wordyPassword);
    }
    for (const m of text.matchAll(LOGIN_PAIR)) addValue(m, 1, 'login-pair', add, shortPassword);
    for (const m of text.matchAll(PASSWORD_CELL)) {
      if (!firstCell(text, m.index)) continue;
      const name = m[1] ?? '';
      const keep = /_pass\W/i.test(m[0])
        ? variablePass
        : /^pass$/i.test(name)
          ? passValue
          : /^pwd?$/i.test(name)
            ? shortPassword
            : wordyPassword;
      addValue(m, 2, 'password-table', add, keep);
    }
    if (text.includes('|')) {
      passwordColumns(text, add);
      pipelessColumns(text, add);
      for (const m of text.matchAll(LOGIN_ROW)) {
        const at = m.indices?.[1];
        if (at && firstCell(text, m.index)) cellValue(text, at[0], at[1], add, true);
      }
    }
    for (const m of text.matchAll(PASSWORD_SET)) {
      addValue(m, 1, 'password-statement', add, setPassword);
    }
    for (const m of text.matchAll(PASSWORD_FOR)) {
      addValue(m, 1, 'password-statement', add, wordyPassword);
    }
    for (const m of text.matchAll(SHORT_STATEMENT)) {
      addValue(m, 1, 'password-statement', add, /^pass/i.test(m[0]) ? passValue : shortPassword);
    }
    for (const m of text.matchAll(PASSWORD_BARE)) {
      addValue(m, 1, 'password-statement', add, typedPassword);
    }
    for (const m of text.matchAll(SHORT_FOR)) {
      addValue(m, 1, 'password-statement', add, shortPassword);
    }
    for (const m of text.matchAll(SHORT_LATER)) {
      addValue(m, 1, 'password-statement', add, shortPassword);
    }
    for (const m of text.matchAll(PW_BARE)) {
      addValue(m, 1, 'password-statement', add, typedPassword);
    }
    passwordList(text, add);
    if (FOREIGN_NAME.test(text)) {
      for (const m of text.matchAll(FOREIGN_STATEMENT)) {
        // A word of the language's own letters stays only written bare (the last group); quoted, it is a password.
        const bare = m[m.length - 1] !== undefined;
        addValue(m, 1, 'password-statement', add, bare ? foreignPassword : wordyPassword);
      }
    }
  }
  if (text.includes('://')) {
    for (const m of text.matchAll(URL_PASSWORD)) addValue(m, 1, 'url-password', add, urlPassword);
  }
  if (/bearer/i.test(text)) {
    for (const m of text.matchAll(BEARER)) addValue(m, 1, 'bearer-token', add, token);
  }
  if (/[!=]=/.test(text)) {
    for (const m of text.matchAll(COMPARED)) addValue(m, 1, 'compared-secret', add, typedPassword);
  }
  // DEV-17895: a password fed on stdin, more command-line password flags, and code.
  if (/stdin|passwd/i.test(text)) {
    for (const m of text.matchAll(STDIN_PIPE)) addValue(m, 1, 'stdin-password', add, password);
    for (const m of text.matchAll(STDIN_HERE)) addValue(m, 1, 'stdin-password', add, password);
  }
  if (text.includes('<<') && /sudo|stdin/i.test(text)) {
    for (const m of text.matchAll(HEREDOC)) addValue(m, 1, 'stdin-password', add, password);
  }
  if (/ipmitool|zip|7z|ldappasswd|openssl/i.test(text)) {
    for (const m of text.matchAll(TOOL_PASSWORD)) addValue(m, 1, 'cli-password', add, password);
    for (const m of text.matchAll(OPENSSL_PASSWD)) addValue(m, 1, 'cli-password', add, password);
  }
  if (/freerdp/i.test(text)) {
    for (const m of text.matchAll(FREERDP)) addValue(m, 1, 'cli-password', add, password);
  }
  if (/net[ \t]+use/i.test(text)) {
    for (const m of text.matchAll(NET_USE)) addValue(m, 1, 'cli-password', add, password);
    for (const m of text.matchAll(NET_USE_FIRST)) addValue(m, 1, 'cli-password', add, password);
  }
  if (/(?:https?|xhs?)[ \t]/i.test(text)) {
    for (const m of text.matchAll(HTTPIE_AUTH)) addValue(m, 1, 'cli-password', add, password);
  }
  if (/rabbitmqctl/i.test(text)) {
    for (const m of text.matchAll(RABBITMQ)) addValue(m, 1, 'cli-password', add, password);
  }
  if (/-cli/i.test(text) && /auth/i.test(text)) {
    for (const m of text.matchAll(REDIS_CLI_AUTH)) addValue(m, 1, 'redis-auth', add, password);
  }
  if (/identified/i.test(text)) {
    for (const m of text.matchAll(IDENTIFIED_BY)) addValue(m, 1, 'sql-password', add, password);
  }
  if (/securestring/i.test(text)) {
    for (const m of text.matchAll(SECURE_STRING)) addValue(m, 1, 'cli-password', add, password);
    for (const m of text.matchAll(SECURE_PIPE)) addValue(m, 1, 'cli-password', add, password);
  }
  if (/expect/i.test(text) && /send/i.test(text)) {
    for (const m of text.matchAll(EXPECT_SEND)) addValue(m, 1, 'expect-send', add, password);
  }
  // Each command rule runs only on a text that holds its command: most hold none.
  if (/curl/i.test(text)) {
    for (const m of text.matchAll(CURL_USER)) addValue(m, 1, 'curl-user', add, password);
  }
  if (/sudo/i.test(text)) {
    for (const m of text.matchAll(SUDO_PIPE)) addValue(m, 1, 'sudo-password', add, password);
    for (const m of text.matchAll(SUDO_HERE)) addValue(m, 1, 'sudo-password', add, password);
  }
  if (/ldap|sqlcmd|bcp|osql|ssh-keygen/i.test(text)) {
    for (const m of text.matchAll(CLI_PASSWORD)) addValue(m, 1, 'cli-password', add, password);
  }
  if (/mongo/i.test(text)) {
    for (const m of text.matchAll(MONGO)) addValue(m, 1, 'cli-password', add, notPort);
  }
  if (/net[ \t]+user/i.test(text)) {
    for (const m of text.matchAll(NET_USER)) addValue(m, 1, 'cli-password', add, password);
  }
  if (/auth[ \t]/i.test(text)) {
    for (const m of text.matchAll(REDIS_AUTH)) addValue(m, 1, 'redis-auth', add, wordyPassword);
  }
  if (/basic/i.test(text)) {
    for (const m of text.matchAll(BASIC_AUTH)) addValue(m, 1, 'basic-auth', add, wordyPassword);
  }
  if (PGPASS_PORT.test(text)) {
    for (const m of text.matchAll(PGPASS)) addValue(m, 1, 'pgpass-password', add, password);
  }
  if (/cookie|curl/i.test(text)) {
    for (const m of text.matchAll(COOKIE_HEADER)) {
      const start = m.indices?.[1]?.[0];
      if (start !== undefined) add(start, start + (m[1] ?? '').trimEnd().length, 'cookie-header');
    }
    for (const m of text.matchAll(COOKIE_FLAG)) addValue(m, 1, 'cookie-flag', add, cookie);
    for (const m of text.matchAll(CURL_COOKIE)) addValue(m, 1, 'cookie-flag', add, cookie);
  }
  for (const [start, end] of randomRuns(text)) add(start, end, 'random-run');
  return spans;
}

const MASK_START = '[redacted:';
/**
 * Whether [start, end) is the kind in a mask that stands in the text. The colon of `curl -u
 * [redacted:secret]` reads as one between a user and a password, and a text that is masked already
 * has to stay as it is: a captured session is masked on the machine, and by the server again.
 */
export const inMask = (text: string, start: number, end: number) =>
  text.startsWith(MASK_START, start - MASK_START.length) &&
  start >= MASK_START.length &&
  /^(?:secret|email|phone|card|iban|ssn)\]$/.test(text.slice(start, Math.min(end, start + 8)));

/** Words one of the password rules needs: a text with none of them skips them all. */
const PASSWORD_WORDS =
  /pass|pw|mysql|mariadb|redis-cli|smb|rpcclient|winexe|cred|log[ \t-]?in|sign[ \t-]?in|kennwort|contrase|senha|wachtwoord|has[łl]o|l[öo]senord|adgangskode|salasana|heslo|parol|пароль/i;

// A value after a name or a flag, quoted or bare. A bare one stops at a space, a quote or a
// backslash, so in a JSON record's raw text it never runs into an escape (`\n`, `\"`): redact
// also reads the record with its escapes read (index.ts), where the value stands alone.
const VALUE = String.raw`(?:'([^'\n]+)'|"([^"\n]+)"|([^\s'"\\]+))`;

/**
 * A value in a sentence or a note: quoted, in backticks, in Markdown bold, or bare. A bare one is
 * 4 to 200 characters with no bracket, brace or parenthesis, and has to end there (a space, a
 * quote, `,`, `;`, `&`, a closing bracket, a backslash or the end): so a call or a type such as
 * `z.string().min(8)` or `Optional[str]` is no value.
 */
const STATED = String.raw`(?:"([^"\n]{1,200})"|'([^'\n]{1,200})'|\x60([^\x60\n]{1,200})\x60|\*\*([^*\n]{1,200})\*\*|([^\s'"\x60,;&(){}[\]<>\\]{4,200})(?=[\s'"\x60,;&)}\]>\\]|$))`;

/** A password's name in English and in the languages a teammate writes notes in. */
export const NAME =
  '(?:pass(?:word|wd|phrase)|passwort|kennwort|contrase(?:ñ|n)a|mot de passe|senha|wachtwoord|has(?:ł|l)o|l(?:ö|o)senord|passord|adgangskode|salasana|heslo|parol(?:a|ă)|пароль)';

/** Before a name: not a letter, a digit or `_` (also outside ASCII, for the names above). */
export const NOT_IN_A_WORD = String.raw`(?<![A-Za-z0-9_\u00C0-\u024F\u0400-\u04FF])`;

/** A verb between a name and its value: `is`, `was now`, `set to`, `has been changed to`. */
export const VERB = String.raw`(?:(?:(?:is|was|has[ \t]+been)[ \t]+)?(?:set|changed|reset|updated)[ \t]+to|(?:is|was)(?:[ \t]+(?:now|still))?)\b`;

/**
 * A shell line continuation: a backslash that ends a line. In a view of a JSON record the line
 * break reads as a tab (index.ts), so a backslash before a tab is one too. A command read across
 * one is still one command, so the command rules read it as a space (DEV-17752).
 */
const CONT = String.raw`\\(?:\r?\n|\t)`;

/** Blanks between two words of a command, or a line continuation and the blanks around it. */
export const SP = String.raw`(?:[ \t]*${CONT}[ \t]*|[ \t]+)`;

/** Before a flag: a blank, or the line break of a continuation. */
export const BREAK = String.raw`(?:[ \t]|(?<=${CONT}))`;

/** A character of a command between its name and a flag: not a line break, `;`, `&`, `|`, quote or backslash; or a continuation. */
const IN_COMMAND = String.raw`(?:[^\n;&|'"\x60\\]|${CONT})`;

/** The same, where a quoted argument may stand between them (`ldapsearch -D "cn=admin" -w ...`). */
export const IN_QUOTED_COMMAND = String.raw`(?:[^\n;&|'"\x60\\]|'[^'\n]{0,200}'|"[^"\n]{0,200}"|${CONT})`;

/**
 * `sshpass -p <password>`, after any of its other options (`sshpass -v -P 'Password:' -p ...`), also
 * in one word with those that take no value (`sshpass -vp ...`).
 */
const SSHPASS = new RegExp(
  String.raw`\bsshpass(?:${SP}(?:-[A-Za-oq-z][^\s'"\\]*|'[^'\n]*'|"[^"\n]*")){0,8}${SP}-[ehvV]{0,4}p[ \t]*${VALUE}`,
  'gd',
);

/**
 * mysql's password glued to its flag (`-pS3cret`), in the same command: no line break (but a
 * continuation), `;`, `&`, `|`, quote or backslash between the command and the flag. `-P` (the
 * port) is another flag.
 */
const MYSQL = new RegExp(
  String.raw`\b(?:mysql(?:dump|admin|import|show|check|slap)?|mariadb(?:-dump|-admin)?)\b${IN_COMMAND}{0,300}?${BREAK}-p${VALUE}`,
  'gd',
);

/**
 * A registry login's `-p` (`docker login -u ci -p ...`, also after global options: `docker -H
 * tcp://h:2375 login`, and `az login`, `az acr login`) and redis-cli's `-a`, in the same command.
 * Elsewhere `-p` is a port or a path and `-a` means all.
 */
const LOGIN_FLAG = new RegExp(
  String.raw`(?:\b(?:(?:docker|podman|nerdctl|buildah|skopeo|oras|crane|az)(?:${SP}-[\w-]+(?:=[^\s'"\\]*|${SP}(?!-)[^\s'"\\]+)?){0,4}|helm${SP}registry|az${SP}acr)${SP}login\b${IN_COMMAND}{0,300}?${BREAK}-p|\b(?:redis|valkey|keydb)-cli\b${IN_COMMAND}{0,300}?${BREAK}-a)(?:=|[ \t]+)(?!-)${VALUE}`,
  'gd',
);

/**
 * curl's `-u user:<password>` and `--user`, also for a proxy (`-U`, `--proxy-user`), quoted or
 * bare, whatever the password reads as. `-u user` alone makes curl ask for one.
 */
const CURL_USER = new RegExp(
  String.raw`\bcurl\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}(?:-[uU][ \t]*|--(?:proxy-)?user(?:=|[ \t]+))(?:'[^'\n:]{0,64}:([^'\n]{1,200})'|"[^"\n:]{0,64}:([^"\n]{1,200})"|[^\s'"\\:]{0,64}:([^\s'"\\]{1,200}))`,
  'gd',
);

/**
 * sudo's options before `-S` (`-k`, `-u root`), and `-S` itself, alone or in a group (`-kS`), or
 * its long form `--stdin` (DEV-17895).
 */
const SUDO_S = String.raw`sudo(?:[ \t]+-[ugpCDhRrTU][ \t]+[^\s|;&-][^\s|;&]*|[ \t]+-[A-RT-Za-z]+|[ \t]+--[\w-]+){0,4}[ \t]+(?:-[A-Za-z]*S|--stdin(?![\w-]))`;

/**
 * Ahead on sudo's command line: `-S` (also in a group) or `--stdin`, looked for once. The letters
 * before the group's first `S` hold none (DEV-32571): with `[A-Za-z]*S[A-Za-z]*` every `S` of a group
 * that a digit follows was tried as that one, and `sudo -` with 100,000 `S` and a `1` took 39 seconds.
 */
const SUDO_STDIN = String.raw`(?=[^\n;&|<]{0,200}?[ \t](?:-[A-RT-Za-z]*S[A-Za-z]*|--stdin)(?![\w-]))`;

/** `echo '<password>' | sudo -S ...`, also with printf (`printf '%s\n' <password>`). */
const SUDO_PIPE = new RegExp(
  String.raw`\b(?:echo|printf)(?:[ \t]+-[neE]{1,3})?(?:[ \t]+(?:'%s(?:\\n)?'|"%s(?:\\n)?"))?[ \t]+${VALUE}[ \t]*\|[ \t]*${SUDO_S}`,
  'gd',
);

/**
 * `sudo -S ... <<< '<password>'`: a here-string on sudo's command line. The `-S` is looked for
 * once, ahead, so a line of many `-S` and no here-string is read once from each sudo.
 */
const SUDO_HERE = new RegExp(
  String.raw`\bsudo\b${SUDO_STDIN}[^\n;&|<]{0,500}?<<<[ \t]*${VALUE}`,
  'gd',
);

/** A flag that makes a command read a password on stdin: docker's `--password-stdin` and the like. */
const PASSWORD_STDIN = String.raw`(?<![\w-])--pass(?:word|phrase)?-stdin(?![\w-])`;

/**
 * What echo or printf writes into a command that reads a password on stdin (DEV-17895): `echo
 * '<password>' | docker login -u ci --password-stdin`, `echo '<password>' | passwd --stdin root`,
 * and `echo -e "<password>\n<password>" | passwd root`, which goes whole.
 */
const STDIN_PIPE = new RegExp(
  String.raw`\b(?:echo|printf)(?:[ \t]+-[neE]{1,3})?(?:[ \t]+(?:'%s(?:\\n)?'|"%s(?:\\n)?"))?[ \t]+${VALUE}[ \t]*\|[ \t]*(?:[^\n;&|]{0,300}?[ \t]${PASSWORD_STDIN}|(?:sudo(?:[ \t]+-[^\s|;&]+){0,4}[ \t]+)?passwd(?![\w.-]))`,
  'gd',
);

/** The same fed by a here-string: `docker login --password-stdin <<< '<password>'`, `passwd --stdin root <<< ...`. */
const STDIN_HERE = new RegExp(
  String.raw`(?:${PASSWORD_STDIN}|\bpasswd\b[^\n;&|<]{0,100}?[ \t]--stdin(?![\w-]))[^\n;&|<]{0,300}?<<<[ \t]*${VALUE}`,
  'gd',
);

/**
 * A here-document fed to a command that reads a password on stdin (DEV-17895): `sudo -S cmd <<EOF`
 * (or `--stdin`), `--password-stdin` and `passwd --stdin`, then the password alone on the next line
 * (`<<-EOF`, `<<'EOF'` and `<<"EOF"` too). A view's tab ends a line as a line break does.
 */
const HEREDOC = new RegExp(
  String.raw`(?:\bsudo\b${SUDO_STDIN}|${PASSWORD_STDIN}|\bpasswd\b(?=[^\n;&|<]{0,100}?[ \t]--stdin(?![\w-])))[^\n;&|<]{0,500}?<<-?[ \t]*(?:'\w{1,40}'|"\w{1,40}"|\\?\w{1,40})[^\n\t]{0,200}?(?:\r?\n|\t)[ \t]{0,40}${VALUE}(?=[ \t]*(?:\r?\n|\t|$))`,
  'gd',
);

/**
 * The password flags of tools whose flag means a password only there: the ldap tools' `-w`,
 * sqlcmd's, bcp's and osql's `-P`, ssh-keygen's `-N` (new passphrase) and `-P` (old one).
 */
const CLI_PASSWORD = new RegExp(
  String.raw`(?:\bldap(?:search|add|modify|delete|passwd|compare|modrdn|whoami|exop|url|vc)\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}-w|\b(?:sqlcmd|bcp|osql)\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}-P|\bssh-keygen\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}-[NP])[ \t]*(?!-)${VALUE}`,
  'gd',
);

/** mongo's and mongosh's `-p <password>` (also mongodump and the other mongo tools). */
const MONGO = new RegExp(
  String.raw`\bmongo(?:sh|dump|restore|import|export|stat|top|files)?\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}-p(?:=|[ \t]+)(?!-)${VALUE}`,
  'gd',
);

/** `net user <user> <password>` (Windows); `*` makes it ask, `/add` alone sets none. */
const NET_USER = new RegExp(
  String.raw`\bnet[ \t]+user[ \t]+(?:"[^"\n]{1,64}"|[^\s"/]{1,64})[ \t]+(?!\/)${VALUE}`,
  'gdi',
);

/**
 * More flags that mean a password only in their tool (DEV-17895): ipmitool's `-P`, zip's and
 * unzip's `-P` (unzip's `-p` is a pipe), 7-Zip's `-p<password>` glued (`-p` alone asks),
 * ldappasswd's `-s` (new) and `-a` (old), and openssl's `-k` (enc; `-kfile` names a file). zip and
 * 7z start a word (`out.zip -P 8080` holds none).
 */
const TOOL_PASSWORD = new RegExp(
  String.raw`(?:\bipmitool\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}-P[ \t]*|(?<![\w.-])(?:un)?zip\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}-P[ \t]*|\bldappasswd\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}-[as][ \t]*|\bopenssl\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}-k[ \t]+|(?<![\w.-])7z[az]?\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}-p)(?!-)${VALUE}`,
  'gd',
);

/**
 * `openssl passwd -6 '<password>'`: the first word after its options (`-salt`, `-in` and the
 * provider options take one); `-stdin` reads it.
 */
const OPENSSL_PASSWD = new RegExp(
  String.raw`\bopenssl${SP}passwd(?:${SP}-(?:salt|in|rand|writerand|provider|provider-path|propquery)${SP}(?:'[^'\n]*'|"[^"\n]*"|[^\s'"\\]+)|${SP}-[\w-]+){0,8}${SP}(?!-)${VALUE}`,
  'gd',
);

/** FreeRDP's `/p:<password>` and `/password:` (xfreerdp, wlfreerdp, sdl-freerdp). */
const FREERDP = new RegExp(
  String.raw`\b(?:x|wl|sdl-)?freerdp3?\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}\/p(?:assword)?:${VALUE}`,
  'gd',
);

/** `net use \\host\share /user:<user> <password>` (Windows); `*` makes it ask. */
const NET_USE = new RegExp(
  String.raw`\bnet[ \t]+use\b[^\n;&|]{0,300}?[ \t]\/u(?:ser)?:(?:"[^"\n]{1,64}"|[^\s"]{1,64})[ \t]+(?!\/)${VALUE}`,
  'gdi',
);

/**
 * `net use Z: \\host\share <password> /user:<user>`, the order Microsoft documents: the word after
 * the share, when `/user:` follows it.
 */
const NET_USE_FIRST = new RegExp(
  String.raw`\bnet[ \t]+use(?:[ \t]+(?:[A-Za-z]:|\*))?[ \t]+(?:\\\\|\/\/)[^\s]{1,300}[ \t]+(?![\/*])${VALUE}(?=[^\n;&|]{0,300}?[ \t]\/u(?:ser)?:)`,
  'gdi',
);

/** httpie's `-a user:<password>` and `--auth` (`http`, `https`, `xh`): as curl's `-u`. */
const HTTPIE_AUTH = new RegExp(
  String.raw`(?<![\w./:-])(?:https?|xhs?)(?=[ \t])${IN_QUOTED_COMMAND}{0,300}?${BREAK}(?:-a[ \t]*|--auth(?:=|[ \t]+))(?:'[^'\n:]{0,64}:([^'\n]{1,200})'|"[^"\n:]{0,64}:([^"\n]{1,200})"|[^\s'"\\:]{0,64}:([^\s'"\\]{1,200}))`,
  'gd',
);

/** `rabbitmqctl add_user <user> <password>` and `change_password <user> <password>`, after its options. */
const RABBITMQ = new RegExp(
  String.raw`\brabbitmqctl(?:${SP}-[\w-]+(?:=[^\s'"\\]*|${SP}(?!-|add_user\b|change_password\b)[^\s'"\\]+)?){0,4}${SP}(?:add_user|change_password)${SP}(?:'[^'\n]{1,64}'|"[^"\n]{1,64}"|[^\s'"\\]{1,64})${SP}(?!-)${VALUE}`,
  'gd',
);

/** `redis-cli -h h AUTH <password>` (or `AUTH <user> <password>`): AUTH as the command's last words. */
const REDIS_CLI_AUTH = new RegExp(
  String.raw`\b(?:redis|valkey|keydb)-cli\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}(?:AUTH|auth)[ ]+(?:[^\s'"\\]{1,64}[ ]+)?${VALUE}(?=[ \t]*(?:[\r\n\t;&|)<>'"\\]|$))`,
  'gd',
);

/** SQL's `IDENTIFIED BY '<password>'` (MySQL, MariaDB), also `IDENTIFIED WITH <plugin> BY`; quoted only. */
const IDENTIFIED_BY =
  /\bidentified[ \t]+(?:with[ \t]+[^\s]{1,64}[ \t]+)?by[ \t]+(?:password[ \t]+)?(?:'([^'\n]{1,200})'|"([^"\n]{1,200})")/dgi;

/** PowerShell's `ConvertTo-SecureString '<password>' -AsPlainText` (also `-String '...'`). */
const SECURE_STRING = new RegExp(
  String.raw`\bConvertTo-SecureString\b(?=[^\n;|]{0,300}?-AsPlainText\b)(?:[ \t]+-(?:AsPlainText|Force)\b)*(?:[ \t]+-String)?[ \t]+(?!-)${VALUE}`,
  'gdi',
);

/** A quoted password piped into it: `'<password>' | ConvertTo-SecureString -AsPlainText`. */
const SECURE_PIPE =
  /(?:'([^'\n]{1,200})'|"([^"\n]{1,200})")(?=[ \t]*\|[ \t]*ConvertTo-SecureString\b[^\n;|]{0,300}?-AsPlainText\b)/dgi;

/**
 * An expect script's `send` after a password prompt: `expect "password:"; send "<password>\r"`,
 * `expect "assword:" { send "..." }`, or `send` on the next line. The `\r` stays.
 */
const EXPECT_SEND =
  /\bexpect(?:[ \t]+-[\w-]+)*[ \t]+(?:"[^"\n]{0,80}?(?:assword|assphrase)[^"\n]{0,80}"|'[^'\n]{0,80}?(?:assword|assphrase)[^'\n]{0,80}'|\{[^}\n]{0,80}?(?:assword|assphrase)[^}\n]{0,80}\}|[^\s"'{}]{0,40}(?:assword|assphrase)[^\s"'{}]{0,40})(?:[ \t]*(?:;|\{|\r?\n)|[ ]*\t)[ \t]*send(?:[ \t]+--)?[ \t]+(?:"([^"\n\t\\]{1,200})(?:\\[rn])?"|\{([^}\n\t\\]{1,200})(?:\\[rn])?\}|([^\s"{};\\]{1,200})(?:\\[rn])?)/dgi;

/**
 * A redis `AUTH <password>` (or `AUTH <user> <password>`) that ends its line, at the start of one
 * or after a prompt (`127.0.0.1:6379> AUTH ...`). Of a run of tabs only the last one starts a line:
 * from each of them the rest of the run was read again. PGPASS does the same.
 */
const REDIS_AUTH = new RegExp(
  String.raw`(?:(?:^|[\n"'>])[ \t]*|\t[ ]*)(?:AUTH|auth)[ \t]+(?:[^\s'"\\]{1,64}[ \t]+)?${VALUE}(?=[ \t]*(?:[\r\n\t"'\\]|$))`,
  'gd',
);

/**
 * `Authorization: Basic <base64>`, whatever its length (gitleaks takes long ones only). Four or
 * more characters are written `{4}` and `*`: V8 counts `{4,}` with one backtrack entry a
 * character and ran out of stack on a value of 8 MB (DEV-17491, scan.ts unrollOpenRepeats).
 */
const BASIC_AUTH =
  /\bauthorization["']?[ \t]*[:=][ \t]*["']?basic[ \t]+([A-Za-z0-9+/]{4}[A-Za-z0-9+/]*={0,2})(?![\w+/=-])/dgi;

/** Words one of the command rules above needs. */

/**
 * A `.pgpass` line: `host:port:database:user:<password>`, alone on its line. The port is a number
 * or `*`, and the database has a letter: a compiler's `file:12:5:...` has a column there.
 */
const PGPASS =
  /(?:(?:^|[\n"'])[ \t]*|\t[ ]*)(?:[A-Za-z0-9*][\w.*-]{0,253}):(?:\d{1,5}|\*):(?=[\w.*-]{0,62}[A-Za-z_*])[\w.*-]{1,63}:[\w.*@-]{1,63}:([^\s'"\\]{1,200})(?=[\s'"\\]|$)/dg;
/** The port and the database of a `.pgpass` line, with a `:` after: a time of day has no letter there. */
const PGPASS_PORT = /:(?:\d{1,5}|\*):(?=[\w.*-]{0,62}[A-Za-z_*])[\w.*-]{1,63}:/;

/** openssl's `-passin pass:<password>` (also `-passout`, `-pass`); `env:` and `file:` name one. */
const PASS_ARGUMENT =
  /(?<![\w-])-(?:passin|passout|pass|passwd|password|kpass)[ \t]+["']?pass:([^\s'"\\]+)/dg;

/** samba's `-U user%<password>` and `-U DOMAIN\user%<password>` (smbclient, rpcclient, smbcacls, smbget, smbmap, winexe). */
const SAMBA_USER = new RegExp(
  String.raw`\b(?:smbclient|rpcclient|smbcacls|smbget|smbmap|smbtree|winexe)\b(?:[^\n;&|"\x60\\]|${CONT}){0,300}?${BREAK}(?:-U|--user(?:name)?)(?:=|[ \t]*)(?:'[^'%\n]{1,64}%([^'\n]+)'|(?:[^\s'"\\%]|\\(?!["'])){1,64}%([^\s'"\\]+))`,
  'dg',
);

/** `echo 'root:<password>' | chpasswd`, also with printf, sudo, or `chpasswd <<< 'root:...'`. */
const CHPASSWD =
  /\b(?:(?:echo|printf)[ \t]+(?:-[en]{1,2}[ \t]+)?(?:'[^':\n]{1,64}:([^'\n]{1,200}?)(?:\\n)?'|"[^":\n]{1,64}:([^"\n]{1,200}?)(?:\\n)?"|[^\s:'"\\|]{1,64}:([^\s'"\\|]{1,200}))[ \t]*\|[ \t]*(?:sudo[ \t]+(?:-\S+[ \t]+){0,4})?chpasswd\b|chpasswd\b[^\n|;&]{0,40}?<<<[ \t]*(?:'[^':\n]{1,64}:([^'\n]{1,200})'|[^\s:'"\\]{1,64}:([^\s'"\\]{1,200})))/dg;

/**
 * `htpasswd -b [-c] <file> <user> <password>`, or with `-n` (no file) `htpasswd -nb <user>
 * <password>`: its options, then up to three arguments (htpasswd).
 */
const ARGUMENT = String.raw`('[^'\n]*'|[^\s'"\\|;&<>]+)`;
const HTPASSWD = new RegExp(
  String.raw`\bhtpasswd((?:${SP}-(?:[A-Za-z]*[Cr]${SP}\d+|[A-Za-z]+)){1,6})${SP}${ARGUMENT}${SP}${ARGUMENT}(?:${SP}${ARGUMENT})?`,
  'gd',
);

/** The password htpasswd was given on its command line (`-b`), unquoted. */
function htpasswd(m: RegExpMatchArray, add: Add) {
  const options = m[1] ?? '';
  if (!/-[A-Za-z]*b/.test(options)) return;
  const group = /-[A-Za-z]*n/.test(options) ? 3 : 4;
  const value = m[group];
  const at = m.indices?.[group];
  if (value === undefined || at === undefined) return;
  const quoted = value.length > 1 && value.startsWith("'") && value.endsWith("'") ? 1 : 0;
  if (password(value.slice(quoted, value.length - quoted))) {
    add(at[0] + quoted, at[1] - quoted, 'htpasswd-password');
  }
}

/**
 * A flag whose name ends in a password word, then `=` or a space and its value: `--password x`,
 * `--db-password=x`, keytool's `-storepass x`, `--pw x`, plink's `-pw x`. `--password-stdin` and
 * `--password-file` end in another word; a value that starts with `-` is the next flag, and one
 * that starts with `pass:`, `env:`, `file:` or `fd:` is openssl's way to give one (PASS_ARGUMENT).
 */
const PASSWORD_FLAG = new RegExp(
  String.raw`(?<![\w-])--?((?:[A-Za-z0-9][\w-]{0,40}?)?(?:password|passwd|passphrase|pass)|(?:[A-Za-z0-9][\w-]{0,40}?[-_])?pwd?)(?:=|[ \t]+)(?!-|(?:pass|env|file|fd):)${VALUE}`,
  'gid',
);

/** Flag names that end in `pass` and hold no password, and the negated flags. */
function plainFlag(name: string): boolean {
  return /^no[-_]|(?:by|com|sur|over|under)pass$/i.test(name);
}

/**
 * A password name, then an assignment, a verb or a dash, then the value: `password: x`,
 * `"password": "x"`, `DB_PASSWORD=x`, `PGPASSWORD=x`, `SSHPASS=x`, `smtp_pass: x`, `password :=
 * "x"`, `password => 'x'`, `the password is x`, `The password is: x`, `the password was set to
 * x`, `Password - x`, `**Password:** x`, `Passwort: x`, and `Password:` with the value alone on
 * the next line. The name may stand in Markdown's bold, italics or backticks, with the colon in them
 * or behind them. A mark behind the colon closes the name's only before a blank: in `password: **x**`
 * it opens the value's.
 */
const PASSWORD_NAMED = new RegExp(
  String.raw`(?:${NAME}|\bsshpass|[A-Za-z0-9]_pass\b)(\w{0,30})(?:\*\*?|__)?["'\x60]?[ \t]{0,3}(?::=|=>|=|\b${VERB}[ \t]*:?|:|(?<=[ \t])[-\u2013\u2014](?=[ \t]))(?:\*\*|__|[*\x60](?=[ \t]))?[ \t]{0,3}(?:\r?\n)?[ \t]{0,12}${STATED}`,
  'dgi',
);

/**
 * The matches of a rule and, inside a value that names a password itself, the one that starts there:
 * of `the password is password was x` the rule takes `password` for the value and would go on behind
 * it. `first` is the group the value's alternatives start at.
 */
function* withInner(text: string, rule: RegExp, first: number): Generator<RegExpMatchArray> {
  const inner = new RegExp(rule);
  for (const m of text.matchAll(rule)) {
    yield m;
    const start = m.indices?.slice(first).find(Boolean)?.[0];
    const end = m.index + m[0].length;
    if (start === undefined || !/pass/i.test(text.slice(start, end))) continue;
    inner.lastIndex = start;
    const next = inner.exec(text);
    if (next && next.index < end) yield next;
  }
}

/**
 * A password name with a type, then its value in quotes (DEV-34294): `password: str = "x"`,
 * `smtp_password: string | undefined = 'x'`. Unquoted it is code (`password: str = os.environ[...]`).
 */
const PASSWORD_TYPED =
  /(pass(?:word|wd|phrase)|(?<![A-Za-z0-9$.-])(?:pass|pwd?)(?![A-Za-z0-9]))(\w{0,30})\??[ \t]{0,3}:[ \t]{0,3}[A-Za-z_][\w.<>[\]]{0,40}(?:[ \t]{0,3}\|[ \t]{0,3}[A-Za-z_][\w.<>[\]]{0,40}){0,3}[ \t]{0,3}=[ \t]{0,3}(?:"([^"\n]{1,200})"|'([^'\n]{1,200})'|\x60([^\x60\n]{1,200})\x60)/dgi;

/**
 * A word and a year in brackets as a password (DEV-34294): `password=Summer(...)`. A bare value with
 * a bracket is a call or a type everywhere else, so only this one goes, and `password: String(2000)`
 * stays (SIZED_TYPE).
 */
const PASSWORD_YEAR =
  /(?:[Pp]ass(?:word|wd|phrase)?|PASS(?:WORD|WD|PHRASE)?|(?<![A-Za-z0-9])(?:[Pp]wd?|PWD?))["']?[ \t]{0,3}(?::=|=(?![=>])|:|\b(?:is|was)\b)[ \t]{0,3}([A-Z][a-z]{2,20}\((?:19[5-9]\d|20[0-3]\d)\)[!#$%&*+.?@^~-]{0,3})(?=[\s'"\x60,;)}\]>\\]|$)/dg;
const SIZED_TYPE =
  /char|string|text|binary|bytes|unicode|column|field|length|random|blob|date|year/i;
/**
 * The password in a URL (DEV-34294): `postgres://app:x@db/ken`, `redis://:x@cache:6379`, also with a
 * `/` in it, and in a URL that another one carries (`?next=postgres://...`). With a dot in its host
 * the end of such a URL reads as an email address too, and is masked as one.
 */
const URL_PASSWORD =
  /:\/\/[^/\s:@"'\x60<>()[\]{}\\]{0,200}:((?:(?!:\/\/)[^@\s"'\x60<>\\]){1,128})@(?!sha\d{3}:)/dg;
/** Not a port and what follows it (`host:8080/@scope/x`), and not a word, as after a password's name. */
const urlPassword = (value: string) => !/^\d{1,5}[/?#,;]/.test(value) && wordyPassword(value);

/**
 * A bearer token (DEV-34294), which gitleaks takes only in a curl command: 8 characters or more in an
 * `Authorization` header, 20 elsewhere, where `Bearer` is a word of a sentence too.
 */
const BEARER =
  /(?:\bauthorization["']?[ \t]{0,3}[:=][ \t]{0,3}["']?bearer[ \t]{1,3}(?=[\w.~+/=-]{8})|\bbearer[ \t]{1,3}(?=[\w.~+/=-]{20}))([\w.~+/=-]{8}[\w.~+/=-]*)/dgi;
/** Letters and digits that change every two or so: a name or a placeholder (`YOUR_API_KEY`) has words. */
function token(value: string): boolean {
  const runs = value.slice(0, 4096).match(RUNS) ?? [];
  const chars = runs.reduce((sum, run) => sum + run.length, 0);
  return password(value) && chars >= 8 && chars / runs.length < 3;
}

/**
 * A secret that code compares with (DEV-34294): `if password == "x":`, `if (apiKey !== 'x')`. Only
 * one typed like a password: `token === 'Bearer'` and `password !== 'required'` are words.
 */
const COMPARED =
  /(?:pass(?:word|wd|phrase)|(?<![A-Za-z0-9])pwd?|secret|(?:api|access|private)[_-]?key)["'\])]{0,3}[ \t]{0,3}(?:!==?|={2,3})[ \t]{0,3}(?:"([^"\n]{4,200})"|'([^'\n]{4,200})'|\x60([^\x60\n]{4,200})\x60)/dgi;

/**
 * `pw: x`, `pwd=x`, `pass: x`, `db_pw=x`, `"pw": "x"`, `**pw:** x`, `\`pw\`: x`: a short password name
 * (group 1) and its value, with Markdown's marks as in PASSWORD_NAMED (DEV-32571).
 */
const PASSWORD_SHORT = new RegExp(
  String.raw`(?:(?<![\w$.-])|(?<=(?<![\w$.-])__))((?:[A-Za-z0-9]{1,30}[_-])?(?:pwd?|pass))(?!(?!__[ \t]{0,3}:)[\w-])(?:["'\x60]|\*\*?|__)?[ \t]{0,3}(?::=|=(?![=>])|:)(?:(?:\x60|\*\*?|__)(?=[ \t]))?[ \t]{0,3}${STATED}`,
  'dgi',
);

/**
 * A password name and its value with a few words between them: `the password for root is x`, `the
 * root password on web-1 was set to x`. The runs of blanks beside the words have an upper end: the
 * words may be blanks too, and with open runs on both sides 8,000 blanks after `password for` took
 * six seconds, on the API's own thread (redaction-blank-runs.test.ts).
 */
const PASSWORD_LATER = new RegExp(
  String.raw`${NOT_IN_A_WORD}${NAME}[ \t]+(?:for|of|on|at|to|in)[ \t]{1,20}(?:[^\n;:!?=.,]|[.,](?=\S)){1,60}?[ \t]{1,20}${VERB}[ \t]*:?[ \t]{0,3}${STATED}`,
  'dgi',
);

/**
 * A password name, what was done to it and a colon, then its value (DEV-17895, the retest's probe):
 * `root password set: x`, `Password changed: x`, `**Password reset:** x`. A date or a time there is
 * when it was done and stays (`password changed: 2026-11-27`, setPassword).
 */
const PASSWORD_SET = new RegExp(
  String.raw`${NOT_IN_A_WORD}pass(?:word|wd|phrase)(?:\*\*|__)?[ \t]+(?:set|changed|reset|updated)(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]{0,3}${STATED}`,
  'dgi',
);

/** `new password x`, `temporary password x`: a password named by what it is, then its value. */
const NEW_PASSWORD = new RegExp(
  String.raw`\b(?:new|temp|temporary|initial|default|one-time)[ \t]+(?:pass(?:word|wd|phrase)|pw)[ \t]+${STATED}`,
  'dgi',
);

/** `use x as the password`, `use x as the root password.` */
const USE_AS_PASSWORD = new RegExp(
  String.raw`\buse[ \t]+${STATED}[ \t]+as[ \t]+(?:(?:the|a|an|your|my|its|our|their)[ \t]+)?(?:[\w-]{1,20}[ \t]+)?(?:pass(?:word|wd|phrase)|pwd?)(?=[ \t]*(?:$|[\t\r\n.,;:!?)\]'"\x60\\])|[ \t]+(?:for|on|to|of|in|with|and|when|if|here|there|now|instead|again|too|below|above)\b)`,
  'dgi',
);

/**
 * A login written as a pair: `log in with admin / x`, `creds are admin:x`, `login: admin:x`. The
 * password is bare or in backticks: `login bindings:"..."` in code is a key and a string.
 */
const LOGIN_PAIR =
  /\b(?:log(?:ged)?[ \t-]?in|sign(?:ed)?[ \t-]?in|creds?|credentials?)\b(?:[ \t]+(?:with|as|using|is|are|was|were)){0,2}(?:[ \t]*:)?[ \t]+(?=[\w.@+-]{0,63}[A-Za-z])[\w.@+-]{1,64}(?:[ \t]*\/[ \t]*|:(?!\/\/))(?:\x60([^\x60\n]{1,200})\x60|([^\s'"\x60,;&(){}[\]<>\\]{4,200})(?=[\s'"\x60,;&)}\]>\\]|$))/dgi;

/**
 * A Markdown table row whose label cell names a password: `| Password | x |`, `| root pw | x |`.
 * Its cells have spaces inside their bars, as Markdown writes them: a regex's `a|password|b` has
 * none. The label is the row's first cell (firstCell): in `| test_login | pass | 3f2a1b |` a
 * test passed.
 */
const PASSWORD_CELL = new RegExp(
  String.raw`\|[ \t]+(?:\*\*|__)?(?:[\w.-]{1,30}[ \t]+){0,3}?(?:[A-Za-z0-9]{1,30}_){0,4}(${NAME}|pwd?|pass)(?:\*\*|__)?[ \t]+\|[ \t]+(?:\x60([^\x60\n|]{1,200})\x60|"([^"\n|]{1,200})"|'([^'\n|]{1,200})'|\*\*([^*\n|]{1,200})\*\*|([^\s|\x60]{1,200}))[ \t]+\|`,
  'dgi',
);

/**
 * Whether the bar at `at` starts a row: before it on its line (after a line break, a tab, a quote
 * or a written `\n`) stand only what a diff, a quote, the Read tool, `cat -n` or `grep -n` puts
 * before a line (`+`, `>`, `12→`, `notes.md:12:`).
 */
function firstCell(text: string, at: number): boolean {
  const line = /(?:^|[\n\t"']|\\n)([^\n\t"'\\]{0,220})$/.exec(
    text.slice(Math.max(0, at - 220), at),
  );
  return line !== null && LINE_PREFIX.test(line[1] ?? '');
}
const LINE_PREFIX = /^[ >+-]*(?:\d+(?:\u2192[ ]*|[ ]{1,4}))?(?:[^\s:|]{1,200}:\d+:)?$/;

/** The user or the key a prompt names: `root`, `'admin'`, `"admin@db"`, `'/root/.ssh/id_ed25519'`. */
const PROMPT_USER = String.raw`(?:'[^'\n]{1,64}'|"[^"\n]{1,64}"|[\w.@-]{1,64})`;

/**
 * A password's prompt kept as a note, then the value on its line: `Password for root: x`,
 * `[sudo] password for admin@db.example.test: x`, and (DEV-17895) `Password for 'admin': x` and
 * ssh's `Enter passphrase for key '/root/.ssh/id_ed25519': x`. Read forward from the name: a
 * lookbehind with a run of blanks in it read every run of spaces again from each of its places.
 */
const PASSWORD_FOR = new RegExp(
  String.raw`${NOT_IN_A_WORD}${NAME}[ \t]+for[ \t]+(?:[\w.@-]{1,64}[ \t]+){0,2}${PROMPT_USER}:[ ]{0,3}${STATED}`,
  'dgi',
);

/** The same after a short name (DEV-17895): `pw for root: x`, `pwd for admin@db: x`. */
const SHORT_FOR = new RegExp(
  String.raw`(?<![\w$.-])pwd?[ \t]+for[ \t]+(?:[\w.@-]{1,64}[ \t]+){0,2}${PROMPT_USER}:[ ]{0,3}${STATED}`,
  'dgi',
);

/** PASSWORD_LATER after a short name (DEV-17895): `the pwd for the db is x`, `the pw for root was x`. */
const SHORT_LATER = new RegExp(
  String.raw`(?<![\w$.-])pwd?[ \t]+(?:for|of|on|at|to|in)[ \t]{1,20}(?:[^\n;:!?=.,]|[.,](?=\S)){1,60}?[ \t]{1,20}${VERB}[ \t]*:?[ \t]{0,3}${STATED}`,
  'dgi',
);

/** `admin pw x` (DEV-17895): the short name with no verb, then a value typed like a password. */
const PW_BARE = new RegExp(String.raw`(?<![\w$.-])pw[ \t]+(?!-)${STATED}`, 'dgi');

/**
 * A plural name, then `:`, `=`, `are` or `were`, then a value or a list of up to ten (DEV-17895):
 * `passwords: x`, `the passwords are x and y`, `Passwords: x, y`. Each value is read as after a
 * password name.
 */
const PASSWORDS = new RegExp(
  String.raw`${NOT_IN_A_WORD}pass(?:words|wds|phrases)(?:\*\*|__)?["']?[ \t]{0,3}(?::=|=(?![=>])|:|(?<=[ \t])(?:are|were)\b(?:[ \t]+(?:now|still))?[ \t]*:?)(?:\*\*|__)?[ \t]{0,3}`,
  'dgi',
);
const LIST_ITEM = new RegExp(
  String.raw`(?:[ \t]*[,;/][ \t]*|[ \t]+(?:and|or|&)[ \t]+)?${STATED}`,
  'dy',
);

function passwordList(text: string, add: Add) {
  for (const m of text.matchAll(PASSWORDS)) {
    LIST_ITEM.lastIndex = m.index + m[0].length;
    for (let n = 0; n < 10; n += 1) {
      const item = LIST_ITEM.exec(text);
      if (!item) break;
      addValue(item, 1, 'password-statement', add, wordyPassword);
    }
  }
}

/** A short name and a verb: `the pw is x`, `root pass was x`, `pwd is now x`. */
const SHORT_STATEMENT = new RegExp(
  String.raw`(?<![\w$.-])(?:pwd?|pass)[ \t]+${VERB}[ \t]*:?[ \t]{0,3}${STATED}`,
  'dgi',
);

/**
 * A password named with no verb, then its value: `with password x`, `try password x`, `admin
 * password x`. Only a value typed like a password goes (typedPassword): `password manager`,
 * `password hashes` and `password 2 of 3` stay.
 */
const PASSWORD_BARE = new RegExp(
  String.raw`${NOT_IN_A_WORD}(?<!-)pass(?:word|wd|phrase)[ \t]+(?!-)${STATED}`,
  'dgi',
);

/**
 * A name in another language with that language's verb: `parola este x`, `Passwort ist x`,
 * `contraseña es x`, `mot de passe est x`, `senha é x`, `hasło to x`, `lösenordet är x`,
 * `passordet er x`, `salasana on x`, `heslo je x`, `пароль это x`. Each name takes only its own
 * verbs: `on` and `to` are English words too. And (DEV-17895) German `lautet` (`das Passwort lautet
 * x`; `heißt` too), and up to eight words between the name and its verb (`parola pentru root este x`, `la
 * contraseña de la base de datos es x`, `das Passwort für root ist x`).
 */
const FOREIGN_NAME =
  /passwort|kennwort|contrase|mot de passe|senha|has[łl]o|senord|passord|adgangskode|salasana|heslo|parol|пароль/i;
const BETWEEN = String.raw`(?:[ \t]+[^\s:;,.!?=]{1,30}){0,8}?`;
const FOREIGN_STATEMENT = new RegExp(
  String.raw`${NOT_IN_A_WORD}(?:(?:passwort|kennwort)${BETWEEN}[ \t]+(?:ist|war|lautet|lautete|hei(?:ß|ss)t)|contrase(?:ñ|n)a${BETWEEN}[ \t]+(?:es|era)|mot de passe${BETWEEN}[ \t]+(?:est|était|etait)|senha${BETWEEN}[ \t]+(?:é|e|era)|has(?:ł|l)o${BETWEEN}[ \t]+(?:to|jest|było|bylo)|l(?:ö|o)senord(?:et)?${BETWEEN}[ \t]+(?:är|ar|var)|passord(?:et)?${BETWEEN}[ \t]+(?:er|var)|adgangskode(?:n)?${BETWEEN}[ \t]+(?:er|var)|salasana${BETWEEN}[ \t]+(?:on|oli)|heslo${BETWEEN}[ \t]+(?:je|bylo)|parol(?:a|ă)${BETWEEN}[ \t]+(?:este|e|era)|пароль${BETWEEN}[ \t]+это)(?=[ \t:])(?:[ \t]+(?:now|acum|jetzt|ahora|maintenant|agora|teraz|nu|nå|nyt|nyní|сейчас))?[ \t]*:?[ \t]{0,3}${STATED}`,
  'dgi',
);

/**
 * After a name in another language and its verb, a bare word of that language's letters alone stays
 * (`parola e greșită`, `Passwort ist geändert`): wordyPassword reads only ASCII letters as words.
 * Quoted (`пароль это "секрет"`), it is a password.
 */
const foreignPassword = (value: string) => wordyPassword(value) && !NATIVE_WORD.test(value);
const NATIVE_WORD = /^(?=[^À-ɏЀ-ӿ]*[À-ɏЀ-ӿ])\p{L}+[.,!?]?$/u;

/**
 * A Markdown table whose header names a password in a column (`| Host | User | Password |`): the
 * separator row (`|---|---|`) is found first, then the header row before it and the rows after it,
 * each behind what a diff, a quote, `cat -n` or the Read tool puts before a line. A row ends at a
 * line break, or a tab where a view reads a JSON record's line break as one. The cells under a
 * column whose header is `password`, `passwd`, `passphrase`, `pw`, `pwd` or a name in another
 * language, with up to three words before it (`DB Password`, `**Password**`) and a note in
 * parentheses after it (`Password (root)`, DEV-17895), are masked. `pass` heads a test result's
 * column (`| test | pass | time |`), so it names none. Under a column headed `Credentials` or
 * `Creds` (columnKind), a cell that holds a login pair has its password masked (`root / x`).
 */
function passwordColumns(text: string, add: Add) {
  underTables(text, add, barredTables(text), (at) => {
    const row = rowAfter(text, at);
    return row ? { cells: cells(text, row[0], row[1]), next: row[1] } : undefined;
  });
}

/** A table: where its rows start, and what each of its columns holds (columnKind). */
type Table = [rows: number, columns: ReturnType<typeof columnKind>[]];

function* barredTables(text: string): Generator<Table> {
  for (const separator of text.matchAll(TABLE_SEPARATOR)) {
    const header = rowBefore(text, separator.index);
    if (!header) continue;
    const columns = cells(text, header[0], header[1]).map(([start, end]) =>
      columnKind(text.slice(start, end).trim()),
    );
    if (columns.some(Boolean)) yield [separator.index + separator[0].length, columns];
  }
}

const PASSWORD_CELLS = 1;
const LOGIN_CELLS = 2;

/**
 * Masks the cells under the password and credentials columns of `tables`, which come top down.
 * `rowAt` is the row that goes on from a place, as its cells and where the next row goes on.
 *
 * A table's rows run on through the tables right under it, so reading them table by table read a
 * row once for every table above it (DEV-32571): 100 kB of a header and a separator, again and
 * again, took 98 seconds, four times as long for twice the text. So the rows are read once here.
 * `heads` holds each place that rows go on from, with the columns of every table whose rows come
 * to it, and the one furthest up moves first: two that come to one place go on as one, and a row
 * masks what each of the tables above it would have masked in it.
 */
function underTables(
  text: string,
  add: Add,
  tables: Iterable<Table>,
  rowAt: (at: number) => { cells: [number, number][]; next: number } | undefined,
) {
  const heads = new Map<number, number[]>();
  const join = (at: number, columns: number[]) => {
    const there = heads.get(at);
    if (!there) {
      heads.set(at, columns);
      return;
    }
    for (const [column, kinds] of columns.entries()) there[column] = (there[column] ?? 0) | kinds;
  };
  /** Moves the heads above `limit` down, row by row, until none is left there. */
  const moveTo = (limit: number) => {
    for (;;) {
      const at = Math.min(...heads.keys());
      if (at >= limit) return;
      const columns = heads.get(at) ?? [];
      heads.delete(at);
      const row = rowAt(at);
      if (!row) continue;
      row.cells.forEach(([start, end], column) => {
        const kinds = columns[column] ?? 0;
        if (kinds & PASSWORD_CELLS) cellValue(text, start, end, add);
        if (kinds & LOGIN_CELLS) cellValue(text, start, end, add, true);
      });
      join(row.next, columns);
    }
  };
  const cellsOf = { password: PASSWORD_CELLS, login: LOGIN_CELLS };
  for (const [rows, columns] of tables) {
    moveTo(rows);
    const kinds = columns.map((kind) => (kind ? cellsOf[kind] : 0));
    join(rows, kinds);
  }
  moveTo(Number.POSITIVE_INFINITY);
}
const TABLE_SEPARATOR = /\|(?:[ \t]*:?-+:?[ \t]*\|)+/g;
/**
 * Where the row after the one before it, which ends at `from`, starts and ends: behind a line break
 * (or a view's tab) and a line's prefix, from its first pipe to the last pipe that only blanks and
 * then a line's end, a tab, a quote, a backslash or the text's end follow. Read by hand, sign by
 * sign and once. It was one pattern, held to `from`:
 * `(?:[ \t]*\r?\n|[ ]*\t)[ \t>+-]*(?:\d+(?:\u2192|\t)[ \t]*)?(\|(?:[^\n\t|]*\|)+)(?=[ \t]*(?:[\r\n\t"'\\]|$))`.
 * Not held to one place, such a pattern reads a run of blanks or of cells again from each of them.
 */
function rowAfter(text: string, from: number): [number, number] | null {
  const blank = (at: number) => text[at] === ' ' || text[at] === '\t';
  /** Behind the prefix of the line that starts at `at`: `> `, `+ `, `- `, then `12→` or `12` and a tab. */
  const row = (at: number) => {
    let start = at;
    while (blank(start) || text[start] === '>' || text[start] === '+' || text[start] === '-')
      start++;
    let digits = start;
    while (isDigit(text[digits])) digits++;
    if (digits === start || (text[digits] !== '\u2192' && text[digits] !== '\t')) return start;
    let after = digits + 1;
    while (blank(after)) after++;
    return after;
  };
  let end = from;
  while (blank(end)) end++;
  if (text[end] === '\r' && text[end + 1] === '\n') end++;
  let start = -1;
  if (text[end] === '\n') start = row(end + 1);
  if (text[start] !== '|') {
    // No line break: a tab, with nothing but spaces before it.
    let tab = from;
    while (text[tab] === ' ') tab++;
    start = text[tab] === '\t' ? row(tab + 1) : -1;
  }
  if (text[start] !== '|') return null;
  let last = -1;
  for (let at = start + 1; at < text.length && text[at] !== '\n' && text[at] !== '\t'; at++) {
    if (text[at] !== '|') continue;
    // Spaces only: a tab is one of the signs that may follow them.
    let next = at + 1;
    while (text[next] === ' ') next++;
    if (next === text.length || ROW_END.includes(text.charAt(next))) last = at + 1;
  }
  return last < 0 ? null : [start, last];
}
const isDigit = (char: string | undefined) => char !== undefined && char >= '0' && char <= '9';
const ROW_END = '\r\n\t"\'\\';
const NOTE = String.raw`(?:[ \t]*\([^()\n]{1,40}\))?`;
const COLUMN_NAME = new RegExp(
  String.raw`^(?:\*\*|__)?(?:[\w.-]{1,30}[ \t]+){0,3}(?:${NAME}|pwd?)${NOTE}(?:\*\*|__)?${NOTE}$`,
  'i',
);

/**
 * A column whose cells hold a login pair (DEV-17895, the retest's probe): `Credentials`, `Creds`,
 * `DB Credentials`, `Credential (root)`. Its cells are read as a login pair (LOGIN_CELL).
 */
const LOGIN_COLUMN = new RegExp(
  String.raw`^(?:\*\*|__)?(?:[\w.-]{1,30}[ \t]+){0,3}cred(?:ential)?s?${NOTE}(?:\*\*|__)?${NOTE}$`,
  'i',
);
const columnKind = (name: string) =>
  COLUMN_NAME.test(name) ? 'password' : LOGIN_COLUMN.test(name) ? 'login' : undefined;

/** A row whose label cell names credentials: `| Credentials | root / x |`; group 1 is the next cell. */
const LOGIN_ROW =
  /\|[ \t]+(?:\*\*|__)?(?:[\w.-]{1,30}[ \t]+){0,3}?cred(?:ential)?s?(?:\*\*|__)?[ \t]+\|([^\n\t|]{1,300})\|/dgi;

/**
 * A login pair as a whole cell: a user with a letter in it, ` / ` or `:` (not `://`), then the
 * password bare, quoted or in backticks, or the whole pair in backticks (`` `root / x` ``). A bare
 * password has no space, bracket or parenthesis: `root / SSH key` and `root / (vault)` hold none.
 */
const LOGIN_CELL =
  /^[ \t]*(\x60?)(?=[\w.@+\\-]{0,63}[A-Za-z])[\w.@+\\-]{1,64}(?:[ \t]*\/[ \t]*|:(?!\/\/))(?:\x60([^\x60\n]{1,200})\x60|"([^"\n]{1,200})"|'([^'\n]{1,200})'|([^\s'"\x60,;&(){}[\]<>\\|]{1,200}))\1[ \t]*$/d;

/**
 * A table written with no outer pipes, as GitHub reads one (DEV-17895): `Host | User | Password`,
 * then `--- | --- | ---`, then its rows. The separator row has a bar between its cells but not at
 * both of its ends (passwordColumns reads that one), the header on the line before has as many
 * cells, and the rows after it run to a line with no bar. Each line may stand behind what a diff,
 * a quote, `cat -n` or the Read tool puts first, and a view's tab ends a line as a line break
 * does. With no bar at its end, a row also ends at a `"` or a backslash, where a JSON record's
 * string ends (a cell in double quotes is read whole), and the header starts after one. The cells
 * under a password column are masked as passwordColumns masks them.
 */
function pipelessColumns(text: string, add: Add) {
  underTables(text, add, pipelessTables(text), (at) => {
    PIPELESS_ROW.lastIndex = at;
    const row = PIPELESS_ROW.exec(text)?.indices?.[1];
    // The rows run to a line with no bar.
    if (!row || !text.slice(row[0], row[1]).includes('|')) return undefined;
    return { cells: looseCells(text, row[0], row[1]), next: row[1] };
  });
}

function* pipelessTables(text: string): Generator<Table> {
  for (const separator of text.matchAll(PIPELESS_SEPARATOR)) {
    const rule = separator.indices?.[1];
    if (!rule || (text[rule[0]] === '|' && text[rule[1] - 1] === '|')) continue;
    const header = lineBefore(text, separator.index);
    if (!header) continue;
    const names = looseCells(text, header[0], header[1]);
    if (names.length !== looseCells(text, rule[0], rule[1]).length) continue;
    const columns = names.map(([start, end]) => columnKind(text.slice(start, end).trim()));
    if (columns.some(Boolean)) yield [separator.index + separator[0].length, columns];
  }
}
const SEPARATOR_CELL = String.raw`[ \t]{0,20}:?-+:?[ \t]{0,20}`;
const PIPELESS_SEPARATOR = new RegExp(
  String.raw`(?<=^|[\n\t])[ >+]{0,20}(?:\d{1,9}(?:→|\t))?(\|?${SEPARATOR_CELL}(?:\|${SEPARATOR_CELL})+\|?)(?=[ \t]{0,20}\r?(?:\n|\t|$))`,
  'dg',
);
const PIPELESS_ROW =
  /[ \t]{0,20}\r?(?:\n|\t)[ >+-]{0,20}(?:\d{1,9}(?:\u2192|\t))?((?:[^\n\t"\\]|"[^"\n\t\\]{1,200}"(?=[ \t]{0,20}(?:[|"\r\n\t]|$))){1,1000})/dy;

/** The line before the line break (or a view's tab) before `at`, as [start, end) after its prefix, when it holds a bar. */
function lineBefore(text: string, at: number): [number, number] | undefined {
  let end = at - 1;
  if (end < 0 || (text[end] !== '\n' && text[end] !== '\t')) return undefined;
  if (text[end - 1] === '\r') end -= 1;
  let start = end;
  while (start > 0 && end - start < 2000 && !'\n\t"\\'.includes(text[start - 1] ?? '\n')) {
    start -= 1;
  }
  start += /^[ >+-]{0,20}(?:\d{1,9}→)?/.exec(text.slice(start, end))?.[0].length ?? 0;
  return text.slice(start, end).includes('|') ? [start, end] : undefined;
}

/** The cells of a row [start, end) with or without its outer bars, as [start, end) each. */
function looseCells(text: string, start: number, end: number): [number, number][] {
  let from = start;
  let to = end;
  while (from < to && (text[from] === ' ' || text[from] === '\t')) from += 1;
  while (to > from && /[ \t\r]/.test(text[to - 1] ?? '')) to -= 1;
  if (text[from] === '|') from += 1;
  if (to > from && text[to - 1] === '|') to -= 1;
  const found: [number, number][] = [];
  for (let at = from; at < to; at += 1) {
    if (text[at] !== '|') continue;
    found.push([from, at]);
    from = at + 1;
  }
  found.push([from, to]);
  return found;
}

/**
 * The header row that ends just before the separator row at `at`: the separator stands after a
 * line break and a line's prefix only, and the header is a whole row on the line before.
 */
function rowBefore(text: string, at: number): [number, number] | undefined {
  let end = at;
  while (end > 0 && end > at - 40 && /[ \t\r\n>+\-0-9\u2192]/.test(text[end - 1] ?? '')) end -= 1;
  if (end === at || text[end - 1] !== '|' || !/[\n\t]/.test(text.slice(end, at))) return undefined;
  let start = end - 1;
  while (start > 0 && end - start < 2000 && !/[\n\t]/.test(text[start - 1] ?? '')) start -= 1;
  const first = text.indexOf('|', start);
  return first >= 0 && first < end - 1 ? [first, end] : undefined;
}

/** The cells of the row [start, end), which starts and ends with a bar, as [start, end) each. */
function cells(text: string, start: number, end: number): [number, number][] {
  const found: [number, number][] = [];
  let from = start + 1;
  for (let at = text.indexOf('|', from); at >= 0 && at < end; at = text.indexOf('|', from)) {
    found.push([from, at]);
    from = at + 1;
  }
  return found;
}

/**
 * Masks a password column's cell: its value inside blanks, and inside backticks, quotes or bold.
 * A credentials cell (`login`) is read as a login pair (LOGIN_CELL), and only its password goes.
 */
function cellValue(text: string, start: number, end: number, add: Add, login = false) {
  const cell = (login ? LOGIN_CELL : PASSWORD_CELL_VALUE).exec(text.slice(start, end));
  if (!cell) return;
  for (let group = login ? 2 : 1; group < cell.length; group++) {
    const at = cell.indices?.[group];
    const value = cell[group];
    if (at === undefined || value === undefined) continue;
    if (shortPassword(value))
      add(start + at[0], start + at[1], login ? 'login-pair' : 'password-table');
    return;
  }
}
const PASSWORD_CELL_VALUE =
  /^[ \t]*(?:\x60([^\x60]+)\x60|"([^"]+)"|'([^']+)'|\*\*([^*]+)\*\*|(\S(?:.*\S)?))[ \t]*$/d;

/** Names that hold a rule, a count or a label about passwords, not a password. */
const NOT_A_PASSWORD_NAME =
  /^_?(?:length|len|min\w*|max\w*|age|days|policy|rules?|strength|attempts|retries|hint|prompt|label|placeholder|field|input|required|reset|expir\w*|changed|updated|type|count|size|timeout|s)$/i;

/**
 * A `Cookie:` or `Set-Cookie:` header, also as a JSON or a dict key (`"cookie": "a=b"`): its
 * value from the first `name=` to the end of the line, a quote or a backslash, so every pair in
 * `a=1; b=2` and a set cookie's attributes go with it. `cookie: string` has no `=` and stays.
 */
const COOKIE_HEADER =
  /(?<![\w-])(?:set-)?cookie["']?[ \t]*:[ \t]*["']?([\w!#$%&*+.^|~-]{1,128}=[^\t\r\n'"`\\]*)/dgi;

/** curl's `--cookie a=b` anywhere (a value with no `=` names a cookie file). */
const COOKIE_FLAG = new RegExp(String.raw`(?<![\w-])--cookie(?:=|[ \t]+)${VALUE}`, 'gd');

/** curl's `-b a=b`, only in a curl command: `-b` is another flag in most tools. */
const CURL_COOKIE = new RegExp(
  String.raw`\bcurl\b[^\n;&|]{0,500}?[ \t]-b(?:=|[ \t]+)${VALUE}`,
  'gd',
);

export type Add = (start: number, end: number, rule: string) => void;

/**
 * Masks the value a match took (its groups from `first` on are the value's alternatives, one of
 * which matched) when `keep` says it is one.
 */
export function addValue(
  m: RegExpMatchArray,
  first: number,
  rule: string,
  add: Add,
  keep: (value: string) => boolean,
) {
  for (let group = first; group < m.length; group++) {
    const value = m[group];
    const at = m.indices?.[group];
    if (value === undefined || at === undefined) continue;
    if (keep(value)) add(at[0], at[1], rule);
    return;
  }
}

/** A cookie flag's value holds a `name=`; one without names a cookie file. */
const cookie = (value: string) => value.includes('=');

/** What follows sshpass's or mysql's flag is a password, whatever it reads as. */
export const password = (value: string) => isPasswordValue(value, false);

/** After a password name or flag, a value of letters written as words is code or prose. */
export const wordyPassword = (value: string) => isPasswordValue(value, true);

/**
 * After a short name (`pw`, `pwd`, `pass`), in a login pair or a table cell: also not a number, a
 * path, a file name or words with spaces, and 64 characters at most. `pass` is a verb and a noun
 * too (`tests pass: "..."`, `pass: 48`, `| pass | 12 |`), and `pwd` a command (`pwd: /srv/app-2`).
 */
const shortPassword = (value: string) =>
  value.length <= 64 &&
  !/\s/.test(value) &&
  wordyPassword(value) &&
  !NUMBER.test(value) &&
  !pathOrFile(value);
export const NUMBER = /^[+-]?\d+(?:[.,:]\d+)*%?$/;

/**
 * After `pass` alone, also not a ticket id (`first pass: DEV-123`, `| pass | DEV-123 |`). After
 * `pw`, a variable (`DB_PASS=`) or a full name a value of that shape (`WELCOME-2026`) is a password.
 */
const passValue = (value: string) => shortPassword(value) && !TICKET.test(value);
export const TICKET = /^[A-Z][A-Z0-9]{1,9}-\d+[.,:;]?$/;

/**
 * After `password set:` (`changed:`, `reset:`, `updated:`): a short password's value that is not
 * the date or the time it was done (`2026-11-27`, `27-11-2026`, `2026-11-27T10:00:00Z`).
 */
const setPassword = (value: string) => shortPassword(value) && !DATE_VALUE.test(value);
export const DATE_VALUE =
  /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}-\d{1,2}-\d{2,4})(?:T\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?[.,;:]?$/i;

/**
 * A word without what ends a sentence or closes Markdown emphasis after it: `password flag.**` is
 * about `flag`. A loop: `/[*_.,:;!?)]+$/` starts again at each of a long run that does not end the text.
 */
export function coreOf(value: string): string {
  let end = value.length;
  while (end > 0 && CLOSING.includes(value.charAt(end - 1))) end--;
  return value.slice(0, end);
}
const CLOSING = '*_.,:;!?)';

/**
 * After a password name with no verb (`admin password x`): a short password's value with a digit
 * or an ASCII symbol in it, and no abbreviation (`e.g.`). A word after the name is what the name
 * is (`password manager`, `Passwort zurücksetzen`).
 */
export const typedPassword = (value: string) => {
  const core = coreOf(value);
  return (
    shortPassword(value) &&
    wordyPassword(core) &&
    /[0-9!-/:-@[-`{-~]/.test(core) &&
    !/^(?:[A-Za-z]\.){2,}$/.test(value)
  );
};

/** In a row labelled `DB_PASS`: typed like a password and no time (`| first_pass | 12ms |`). */
const variablePass = (value: string) =>
  passValue(value) && typedPassword(value) && !/^\d+(?:\.\d+)?[a-z]{1,3}$/.test(value);

/** A password flag that a port mapping can follow too (`docker run --name mongo -p 27017:27017`). */
const notPort = (value: string) => password(value) && !/^[\d.:/-]+$/.test(value);

/**
 * A path or a file name: one that starts with `/`, `~` or `.`, or whose parts are lower-case
 * words, digits, `.`, `_` and `-` (`tests/foo.test.ts`), a file name (`app.e2e.ts`) or a test id
 * (`a.py::test_b`). A `/` alone makes no path: a password in base64 (`Xk9/mP2+qR`) or a person's
 * (`Summer/2026`) has one. So a value with a `+`, or with a part that mixes both cases and a digit,
 * is none.
 */
export function pathOrFile(value: string): boolean {
  if (/::|\.[a-z]{1,4}$/.test(value)) return true;
  if (!/^[/~.]/.test(value) && !value.includes('/')) return false;
  if (value.includes('+')) return false;
  const parts = value.split('/');
  if (parts.some((part) => /\d/.test(part) && /[a-z]/.test(part) && /[A-Z]/.test(part))) {
    return false;
  }
  return /^[/~.]/.test(value) || parts.every((part) => /^[a-z0-9._-]*$/.test(part));
}

/**
 * After an upper-case `PASS:`, a test's name is a test result (`--- PASS: TestParse2 (0.00s)`
 * from go test, `PASS: test_foo` from automake): a name of letters, `_`, `-`, `/` and `.`, with
 * no digit or starting with `Test`.
 */
const passedTest = (value: string) =>
  !(/^[A-Za-z_][\w/.-]*$/.test(value) && (!/\d/.test(value) || /^Test/.test(value))) &&
  passValue(value);

/** A run of letters is word-like when its letter runs average three letters or more. */
const WORDS = /^[A-Za-z_./:,!?' -]+$/;
const LETTER_RUNS = /[A-Z]?[a-z]+|[A-Z]+/g;

function isPasswordValue(value: string, words: boolean): boolean {
  if (value.length < 4) return false;
  // A mask, also after a view's tab (a quoted value that starts on the next line).
  if (/^\s*\[redacted:/.test(value) || /^1password$/i.test(value)) return false;
  // A reference, a template or a type: `$PW`, `${PW}`, `%(pw)s`, `{{ pw }}`, `<password>`, `&str`,
  // `*string`, `@Value`, `!Ref`; or an escape in code (`✓`).
  if (/^[$%{<&*@!\\]/.test(value)) return noVariable(value);
  // A URL: one with a password in it is the gitleaks rules' (a reset link is no password).
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;
  if (value === value.charAt(0).repeat(value.length)) return false; // xxxx, ****, ....
  // `...`, `--`: an elision in a doc. A letter of any language counts (`секрет`), as in the uploader.
  if (!/[\p{L}\p{N}]/u.test(value)) return false;
  if (words && WORDS.test(value)) {
    const runs = value.match(LETTER_RUNS) ?? [];
    const letters = runs.reduce((sum, run) => sum + run.length, 0);
    if (runs.length > 0 && letters / runs.length >= 3) return false;
  }
  return true;
}

/**
 * Whether a value that starts with a `$` is a password and no variable (DEV-34294): one word in both
 * cases with a digit before a letter, or three digits together. `$DB_PASSWORD`, `$pw2`, `$user1_name`
 * and a name that says what it holds (`$db1Password`, `$oauth2Token`) are variables.
 */
function noVariable(value: string): boolean {
  const name = /^\$(\w{6,64})[.,:;!?]*$/.exec(value)?.[1];
  if (!name || !/\d(?:[A-Za-z]|\d\d)/.test(name)) return false;
  return /[a-z]/.test(name) && /[A-Z]/.test(name) && !SAYS_WHAT_IT_HOLDS.test(name);
}
const SAYS_WHAT_IT_HOLDS =
  /(?:[Pp]ass(?:word|wd|phrase)|(?:[Pp]ass|[Pp]wd?|[Kk]ey|[Aa]uth|[Uu]ser|[Vv]alue|[Nn]ame|[Hh]ash)(?![a-z])|[Tt]oken|[Ss]ecret|[Cc]red)/;

// ---- Long runs that look machine-made: mask.py's _random, ported ------------------------------

const URL = /\b(?:https?|op):\/\/[^\s<>"'`)\]]+/g;
const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const DATE = /\d{4}[-/]\d{2}[-/]\d{2}(?:T\d{2}[-:]\d{2}(?:[-:]\d{2})?(?:[.-]\d+)?Z?)?/g;
const GIT_SHA = /^[0-9a-f]{40}$/;
const RUNS = /[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g;

const isAlnum = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
/** A base64 or base64url character: `A-Z a-z 0-9 + / = _ -`. */
const isBase64 = (c: number) =>
  isAlnum(c) || c === 43 || c === 47 || c === 61 || c === 95 || c === 45;
const isHex = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);

/**
 * The longest runs of characters `inside` takes, `min` long or more, as [start, end). Each stretch of
 * `min` characters is read from its end: a character outside rules out every start up to it, so most
 * of an ordinary text is never looked at.
 */
function scan(text: string, inside: (code: number) => boolean, min: number): [number, number][] {
  const found: [number, number][] = [];
  let start = 0; // the text's start, or right behind a character outside
  while (start + min <= text.length) {
    let at = start + min - 1;
    while (at >= start && inside(text.charCodeAt(at))) at -= 1;
    if (at >= start) {
      start = at + 1;
      continue;
    }
    let end = start + min;
    while (end < text.length && inside(text.charCodeAt(end))) end += 1;
    found.push([start, end]);
    start = end + 1;
  }
  return found;
}

function every(text: string, inside: (code: number) => boolean): boolean {
  for (let i = 0; i < text.length; i += 1) if (!inside(text.charCodeAt(i))) return false;
  return true;
}

/**
 * The runs of 32 or more base64, base64url or hex characters outside a URL that look machine-made
 * (machineMade), as [start, end) of the text. A run that starts with `/` is a path: each of its
 * parts is judged alone, so only a random part of it goes. A URL's path often looks random (a
 * pull request, a shared doc), and a secret in its query has a name that gitleaks reads.
 */
function randomRuns(text: string): [number, number][] {
  const urls = [...text.matchAll(URL)].map((m) => [m.index, m.index + m[0].length] as const);
  const runs: [number, number][] = [];
  let u = 0;
  for (const [found, end] of scan(text, isBase64, 32)) {
    // In a JSON record's raw text a line's first word follows the letter of `\n` or `\t`: the
    // letter is no part of it (a git hash that starts a line of `git log` output).
    const start = text[found - 1] === '\\' && /[nrtbf]/.test(text[found] ?? '') ? found + 1 : found;
    if (end - start < 32) continue;
    while (u < urls.length && (urls[u]?.[1] ?? 0) <= start) u += 1;
    if (u < urls.length && (urls[u]?.[0] ?? end) < end) continue;
    if (idValue(text, start, end) || isDigest(text, start, end)) continue;
    const run = text.slice(start, end);
    if (!run.startsWith('/')) {
      if (machineMade(run) || isNamedSha1(text, start, run)) runs.push([start, end]);
      continue;
    }
    let at = start;
    for (const part of run.split('/')) {
      if (part !== '' && machineMade(part)) runs.push([at, at + part.length]);
      at += part.length + 1;
    }
  }
  return runs;
}

/**
 * Whether [start, end) is the whole string value of a JSON key that names an id (`"id"`,
 * `"parentUuid"`, `"tool_use_id"`, `"call_id"`) or Gemini's `"$rewindTo"`. The session readers
 * find a message, and pair a tool call with its result, by these values (loop/transcript.ts,
 * loop/outcomes.ts): masked, distinct ids would all read `[redacted:secret]`. Only a key in the
 * record's own JSON counts: in a JSON record's raw text, a key inside a message (`\"id\"`) is
 * escaped, so an id quoted in tool output is masked.
 */
function idValue(text: string, start: number, end: number): boolean {
  if (text[end] !== '"') return false;
  return ID_KEY_BEFORE.test(text.slice(Math.max(0, start - 64), start));
}
const ID_KEY_BEFORE = /"(?:\$rewindTo|[A-Za-z_]*(?:id|Id|ID|uuid|Uuid|UUID))"[ \t]*:[ \t]*"$/;

/**
 * Whether [start, end) says by how it is written that it is a hash or a trace's id and no key
 * (DEV-34294): the digest `sha256:` stands before (also sha384 and sha512, each of its own length),
 * a lock file's `sha512-<base64>`, an image tagged `sha-<commit>`, OpenTelemetry's 32 digits after
 * `trace_id`, and a `traceparent` header's value. A bare MD5 or SHA-256 reads as a key does and goes,
 * and so does one behind a secret's name (`API_KEY=sha256:...`, isNamedSecret).
 */
function isDigest(text: string, start: number, end: number): boolean {
  if (end - start > 160) return false;
  const run = text.slice(start, end);
  const before = text.slice(Math.max(0, start - NAME_NEAR), start);
  if (WHOLE_DIGEST.test(run)) return !isNamedSecret(before);
  if (!/^[0-9a-f]{32}(?:[0-9a-f]{32}|[0-9a-f]{64}|[0-9a-f]{96})?$/.test(run)) return false;
  const isHash =
    run.length === 32
      ? TRACE_ID_BEFORE.test(before)
      : SHA_BEFORE.exec(before)?.[1] === String(run.length * 4);
  return isHash && !isNamedSecret(before);
}
/**
 * Whether `run` at `start` is 40 digits behind `sha1:` and a secret's name (`TOKEN=sha1:...`). Without
 * `sha1:` 40 digits read as a commit's (GIT_SHA), whatever stands before them.
 */
function isNamedSha1(text: string, start: number, run: string): boolean {
  if (!GIT_SHA.test(run)) return false;
  const before = text.slice(Math.max(0, start - NAME_NEAR), start);
  return SHA1_BEFORE.test(before) && isNamedSecret(before);
}
const WHOLE_DIGEST =
  /^(?:sha1-[A-Za-z0-9+/]{27}=|sha256-[A-Za-z0-9+/]{43}=|sha384-[A-Za-z0-9+/]{64}|sha512-[A-Za-z0-9+/]{86}==|sha-[0-9a-f]{40}|00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]|trace_?[iI]d=[0-9a-f]{32})$/;
/** Behind nothing, or the letter of a line break's escape in a JSON record's raw text. */
const SHA_BEFORE = /(?:^|[^A-Za-z0-9]|\\[nrt])sha(256|384|512):$/;
const SHA1_BEFORE = /(?:^|[^A-Za-z0-9]|\\[nrt])sha1:$/;
/** How far before a hash the name it goes by is looked for. */
const NAME_NEAR = 200;
/**
 * Whether what stands before a hash names a secret: all before it on its line, and the line above when
 * that is nothing. An image's own name before `@sha256:` does not count, nor what stands before
 * `"integrity":` or `"trace_id":` in a record.
 */
function isNamedSecret(before: string): boolean {
  const lines = before.replace(IMAGE_BEFORE, '').split(/[\n\t]|\\+[nrt]/);
  const last = lines.at(-1) ?? '';
  const line = /[A-Za-z0-9]/.test(last) ? last : `${lines.at(-2) ?? ''} ${last}`;
  return !HASH_NAME.test(line) && (SECRET_NAME.test(line) || KEY_NAME.test(line));
}
const IMAGE_BEFORE = /(?:(?<![\w./:-])[\w./:-]{1,200}@)?sha(?:1|\d{3}):$/;
const HASH_NAME =
  /(?:^|[{,])[\\"' ]{0,8}(?:integrity|digest|checksum|trace[_-]?id)[\\"' ]{0,8}[:=]?[\\"' ]{0,8}$/i;
const SECRET_NAME =
  /token|secret|passw|passphrase|bearer|credential|kennwort|(?<![a-z0-9])(?:pwd?|auth(?:orization)?)(?![a-z0-9])/i;
/** `apiKey`, `KEY_HEX`, `DB_PASS`: the end of a word, or of a part of one. `keycloak` and `KEYCLOAK` are none. */
const KEY_NAME = /(?:[Kk]ey|KEY|[Pp]ass|PASS)[Ss]?(?![a-z]|(?<=[A-Z])[A-Z])/;
const TRACE_ID_BEFORE = /(?:^|[^A-Za-z0-9]|\\[nrt])trace[_-]?id["'\\ ]{0,8}[:=]["'\\ ]{0,8}$/i;

/**
 * mask.py's _random: hex of 32 characters or more that is not a git hash (and, here, not a run of a
 * few characters repeated), or a string that mixes
 * letters and digits in short runs (keys switch between upper case, lower case and digits every
 * two characters or so; names, slugs and paths keep whole words together) and carries 3.8 bits or
 * more a character. UUIDs and dates in a name are left out first.
 */
function machineMade(run: string): boolean {
  const s = run.replace(UUID, '-').replace(DATE, '-');
  if (GIT_SHA.test(s)) return false;
  // A hex part: 32 or more hex characters between two characters that are not letters or digits.
  for (const [start, end] of scan(s, isAlnum, 32)) {
    const hex = s.slice(start, end);
    if (!every(hex, isHex)) continue;
    // Over 2.5 bits a character, which random hex of 32 characters always carries (2.7 at the
    // least in 200,000 tries): a run such as `aaaa...` or `deadbeefdeadbeef...` stays.
    if (/[a-fA-F]/.test(hex) && !GIT_SHA.test(hex) && entropy(hex) > 2.5) return true;
  }
  if (!/[A-Za-z]/.test(s) || !/[0-9]/.test(s)) return false;
  let runs = 0;
  let chars = 0;
  for (const m of s.matchAll(RUNS)) {
    runs += 1;
    chars += m[0].length;
  }
  if (chars < 24 || chars / runs >= 3) return false;
  return entropy(s) >= 3.8;
}

/** Shannon entropy in bits per character, over UTF-16 units as mask.py's run is ASCII. */
function entropy(s: string): number {
  // Every run here is ASCII: base64 characters, and `-` where a UUID or a date was.
  const counts = new Uint32Array(128);
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i) & 127;
    counts[c] = (counts[c] ?? 0) + 1;
  }
  let sum = 0;
  for (const n of counts) {
    if (n === 0) continue;
    const p = n / s.length;
    sum -= p * Math.log2(p);
  }
  return sum;
}
