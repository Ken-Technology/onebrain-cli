import type { Span } from './detector.ts';
import { KEY_ID_LENGTH, KEY_PREFIX, KEY_SECRET_LENGTH } from './key-format.ts';
import {
  type Add,
  addValue,
  BREAK,
  coreOf,
  DATE_VALUE,
  IN_QUOTED_COMMAND,
  inMask,
  NAME,
  NOT_IN_A_WORD,
  NUMBER,
  password,
  pathOrFile,
  SP,
  TICKET,
  typedPassword,
  VERB,
  wordyPassword,
} from './tool-output.ts';

/**
 * More of what tool output and a chat carry (DEV-34294, the check of the capture's masking): the
 * sentences people give a password in, in English, German, Spanish and Romanian, and what tool-output.ts
 * does not read.
 *
 * Sentences: a name and where it belongs, then `:` (`Password for staging = x`, `Passwort für die
 * Datenbank: x`, `parola de la wifi: x`); a name in German, Romanian or another language with the
 * value right behind it (`mit dem Passwort x`, `folosește parola x`); `the root pass for the box is
 * x`, `das PW ist x`, `the password I set on web-1 is x`; a password that was changed (`changed the
 * password to x`, `Kennwort wurde auf x geändert`, `am schimbat parola în x`); a login (`Zugangsdaten: admin / x`, `use admin / x to log
 * in`, `log in as deploy with x`); `try x as the sudo password`, `x als Passwort`, `x ca parolă`;
 * `the secret is x`, `Geheimnis: x`, `secretul este x`; a key or a token (`der API-Schlüssel lautet
 * x`, `pagerduty token x`); and a passphrase of several words.
 *
 * Elsewhere: what `echo $DB_PASSWORD`, `printenv` and `op read` print on the next line; a YAML block
 * (`API_TOKEN: >-`, then the value); a login's `"username": "x", "value": "x"`; a word in an env file
 * (`DB_PASS=...`); a private key whose end is cut off; `gh secret set`, `cqlsh -p`, `sqlplus user/x@`, Go's `user:x@tcp(`; Composio's
 * `ak_` key; a token of a known length that a line break parts; PHP's `define('DB_PASSWORD', 'x')`, XML's
 * `<password>x</password>`, the secret in an `otpauth://` address, and the table of `vault kv get`.
 *
 * A sentence has no syntax that tells a password from a word, so a bare value counts only when it is
 * typed like one (said, made): `the secret is patience` and `Passwort zurücksetzen` stay. A sentence
 * that names no password (`I changed it to x`) and a secret that two messages share stay too.
 *
 * Every rule runs only on a text with one of its words, starts at a word and has bounded gaps, so
 * each search is linear.
 */
export function findStatedSecrets(text: string): Span[] {
  const spans: Span[] = [];
  const add: Add = (start, end, rule) => {
    if (start < end && !inMask(text, start, end)) spans.push({ start, end, kind: 'secret', rule });
  };
  const read = (rule: RegExp, name: string, keep: (value: string) => boolean) => {
    for (const m of text.matchAll(rule)) addValue(m, 1, name, add, keep);
  };
  if (NAMED.test(text)) {
    read(PLACED, 'password-statement', said);
    read(SHORT_BARE, 'password-statement', made);
    read(SHORT_VERB, 'password-statement', said);
    read(WITH_CLAUSE, 'password-statement', said);
    if (text.includes('&')) read(AMPERSAND, 'password-statement', said);
    if (text.includes('?')) read(ASKED, 'password-statement', made);
    if (/[ \t]to[ \t]/i.test(text)) read(CHANGED_TO, 'password-statement', made);
    if (/[ \t]as[ \t]/i.test(text)) read(GIVEN_AS, 'password-statement', made);
    if (text.includes('_PASS')) read(ENV_WORD, 'password-statement', envWord);
    if (FOREIGN.test(text)) {
      read(FOREIGN_BARE, 'password-statement', said);
      read(CHANGED_DE, 'password-statement', said);
      read(CHANGED_RO, 'password-statement', said);
      read(CHANGED_ES, 'password-statement', said);
      read(GIVEN_ALS, 'password-statement', made);
    }
  }
  if (LOGIN.test(text)) {
    read(FOREIGN_LOGIN, 'login-pair', said);
    read(USE_LOGIN, 'login-pair', made);
    read(LOGIN_WITH, 'login-pair', made);
  }
  if (/secret|geheimnis/i.test(text)) read(SECRET_IS, 'secret-statement', made);
  if (/key|token|schl(?:ü|ue)ssel|cheia|jeton/i.test(text)) read(KEY_IS, 'key-statement', keyValue);
  if (/phrase|mnemonic/i.test(text)) read(PHRASE, 'passphrase', phrase);
  if (/echo|printenv/.test(text)) read(ECHOED, 'printed-secret', printed);
  if (/\bop[ \t]+read/.test(text)) read(OP_READ, 'printed-secret', printed);
  if (/:[ \t]{1,3}[|>]/.test(text)) read(YAML_BLOCK, 'yaml-block', made);
  if (/"value"/.test(text)) read(LOGIN_VALUE, 'login-pair', made);
  if (/gh[ \t]+secret/.test(text)) {
    read(GH_SECRET, 'cli-secret', password);
    read(GH_SECRET_PIPE, 'cli-secret', password);
  }
  if (/cqlsh/.test(text)) read(CQLSH, 'cli-password', password);
  if (/sqlplus|sqlldr|expdp|impdp|rman/i.test(text)) read(ORACLE, 'cli-password', wordyPassword);
  if (/@(?:tcp|udp|unix)/.test(text)) read(GO_DSN, 'url-password', wordyPassword);
  if (text.includes('ak_')) read(COMPOSIO, 'composio-key', keyValue);
  if (/define[ \t]{0,3}\(/i.test(text)) {
    for (const m of text.matchAll(DEFINED)) {
      addValue(m, 2, 'defined-secret', add, /pass|pwd?$/i.test(m[1] ?? '') ? defined : salt);
    }
  }
  if (text.includes('</')) {
    for (const m of text.matchAll(XML_PASSWORD)) addValue(m, 2, 'xml-password', add, wordyPassword);
  }
  if (/otpauth/i.test(text)) read(OTP_ADDRESS, 'otp-secret', password);
  if (/key[ ]{2,}value/i.test(text)) vaultTable(text, add);
  if (text.includes('PRIVATE KEY-----')) {
    for (const m of text.matchAll(CUT_KEY)) addValue(m, 1, 'private-key', add, () => true);
  }
  if (WRAPPING.test(text)) wrapped(text, add);
  return spans;
}

/** Words the sentence rules need. */
const NAMED =
  /pass|pw|kennwort|contrase|senha|wachtwoord|has[łl]o|senord|adgangskode|salasana|heslo|parol|пароль/i;
const FOREIGN =
  /passwort|kennwort|\bpw|contrase|mot de passe|senha|wachtwoord|has[łl]o|senord|passord|adgangskode|salasana|heslo|parol|пароль/i;
const LOGIN = /log|sign|meld|zugangs|anmelde|dat[ae]|creden|identifiant|como|[ \t]ca[ \t]/i;

/** Any password's name, long or short (`pw`, `pwd`, `pass`). */
const ANY_NAME = String.raw`(?:${NOT_IN_A_WORD}${NAME}|(?<![\w$.\u002d])(?:pwd?|pass)(?![\w\u002d]))`;
/** A blank and a word of a sentence. */
const WORD = String.raw`[ \t]{1,20}[^\s:;,!?=()[\]{}<>"'\x60\\|]{1,40}`;
/** `:`, `=` or `:=` between a name and its value, also behind Markdown's bold. */
const COLON = String.raw`(?:\*\*|__)?[ \t]{0,3}(?::=|=(?![=>])|:)(?:\*\*|__)?[ \t]{0,3}`;

/**
 * A value as a person writes it: quoted, in backticks, in bold, or bare. A bare one may hold an `&`
 * (in a sentence it parts no two values as it does in a URL's query) and ends at a blank, a quote,
 * `,`, `;`, a bracket or the end.
 */
const WRITTEN = String.raw`(?:"([^"\n]{1,200})"|'([^'\n]{1,200})'|\x60([^\x60\n]{1,200})\x60|\*\*([^*\n]{1,200})\*\*|([^\s'"\x60,;(){}[\]<>\\]{4,200})(?=[\s'"\x60,;)}\]>\\]|$))`;

const PLACE =
  '(?:for|of|on|at|to|in|as|from|before|für|fuer|von|vom|zu|zum|zur|auf|bei|beim|im|am|de|del|du|des|la|pentru|din|pe|al|ale|para|pour|voor|till|til|dla|na)';

/** `Password for staging = x`, `the same pw as before: x`, `Passwort für die Datenbank: x`, `parola de la wifi: x`. */
const PLACED = new RegExp(
  String.raw`${ANY_NAME}[ \t]{1,20}${PLACE}(?:${WORD}){0,5}${COLON}${WRITTEN}`,
  'dgi',
);

/** A bare value with an `&`, which the other sentence rules end at: `the password is x&y`, `pw: x&y`. */
const AMPERSAND = new RegExp(
  String.raw`${ANY_NAME}(?:[ \t]+(?:${VERB}|ist|war|lautet|hei(?:ß|ss)t|este|e)[ \t]*:?|[ \t]{0,3}:)[ \t]{1,3}([^\s'"\x60,;&(){}[\]<>\\]{1,100}&[^\s'"\x60,;(){}[\]<>\\]{1,100})(?=[\s'"\x60,;)}\]>\\]|$)`,
  'dgi',
);

/** `pwd x works for the admin panel`; after `pw` tool-output.ts reads it. */
const SHORT_BARE = new RegExp(String.raw`(?<![\w$.\u002d])pwd?[ \t]+(?!-)${WRITTEN}`, 'dgi');

/** A short name with a verb: `the root pass for the box is x`, `das PW ist x`, `PW für root lautet x`. */
const SHORT_VERB = new RegExp(
  String.raw`(?<![\w$.\u002d])(?:pwd?|pass)(?:${WORD}){0,5}?[ \t]+(?:is|was|ist|war|lautet|hei(?:ß|ss)t|este|era)[ \t]*:?[ \t]{1,3}${WRITTEN}`,
  'dgi',
);

/**
 * A password and what somebody did with it, then its value: `the password I set on web-1 is x`, `the
 * password that we use there: x`. The value stands behind the first verb, so what a sentence goes on to
 * say of something else stays: `the password I set is wrong and the branch is x`.
 */
const WHO = String.raw`(?:i|you|he|she|it|we|they)(?:['\u2019][a-z]{1,2})?`;
const WITH_CLAUSE = new RegExp(
  String.raw`${ANY_NAME}[ \t]{1,20}(?:(?:that|which)(?:[ \t]{1,20}${WHO})?|${WHO}|set|used|given)(?:(?![ \t]{1,20}(?:and|but|or|so|because|if|is|was)[ \t])${WORD}(?<!\.)){0,8}?(?:[ \t]{1,20}${VERB}[ \t]*:?|[ \t]{0,3}:)[ \t]{1,3}${WRITTEN}`,
  'dgi',
);

/** A question for a password and its answer, alone on the next line: `What is the admin password?`. */
const ASKED = new RegExp(
  String.raw`${ANY_NAME}(?:${WORD}){0,5}[ \t]?\?[ \t]{0,3}(?:\r?\n|\t)[ \t]{0,12}${WRITTEN}(?=[ \t]*(?:[\r\n\t"\\]|$))`,
  'dgi',
);

/** `changed the password to x`, `set the root password on web-1 to x`. */
const CHANGED_TO = new RegExp(
  String.raw`\b(?:changed?|changing|set|reset|updated?|rotated?|switched)(?:[ \t]+[\w'-]{1,20}){0,4}?[ \t]+(?:pass(?:word|wd|phrase)?|pwd?)(?:[ \t]+(?:for|of|on|at|in)(?:${WORD}){1,4}?)?[ \t]+to[ \t]{1,3}${WRITTEN}`,
  'dgi',
);

/** `try x as the sudo password`; tool-output.ts reads `use x as the password`. */
const GIVEN_AS = new RegExp(
  String.raw`\b(?:use|try|enter|type|take|put|with|using|set)[ \t]+${WRITTEN}[ \t]+as[ \t]+(?:(?:the|a|an|your|my|its|our|their)[ \t]+)?(?:[\w-]{1,20}[ \t]+)?(?:pass(?:word|wd|phrase)|pwd?)(?![\w-]|[ \t]+(?:hash|manager|field|policy|type|algo))`,
  'dgi',
);

/**
 * A name in another language and the value right behind it: `Benutzername root, Passwort x`, `mit dem
 * Passwort x`, `folosește parola x`, `parola nouă x`.
 */
const FOREIGN_BARE = new RegExp(
  String.raw`${NOT_IN_A_WORD}(?:passwort|kennwort|contrase(?:ñ|n)a|mot de passe|senha|wachtwoord|has(?:ł|l)o|l(?:ö|o)senord(?:et)?|passord(?:et)?|adgangskoden?|salasana|heslo|parol(?:a|ă)(?:[ \t]+(?:nou|temporar)(?:a|ă))?|пароль)[ \t]+(?!-)${WRITTEN}`,
  'dgi',
);

/** `Das Kennwort wurde auf x geändert`, `habe das PW auf x gesetzt`, `Passwort geändert auf x`. */
const CHANGED_DE = new RegExp(
  String.raw`(?:${NOT_IN_A_WORD}(?:passwort|kennwort)|(?<![\w$.\u002d])pw)(?:${WORD}){0,5}?[ \t]+(?:auf|zu|in)[ \t]{1,3}${WRITTEN}(?:[ \t]+(?:um|zurück|zurueck)?(?:ge(?:ä|ae)ndert|gesetzt|gestellt|(?:ä|ae)ndern|setzen|stellen)|(?<=(?:ge(?:ä|ae)ndert|gesetzt|gestellt)[ \t]{1,3}(?:auf|zu|in)[ \t]{1,3}[^\s]{1,200}))`,
  'dgi',
);

/** `am schimbat parola în x`, `parola a fost schimbată în x`, `setează parola la x`. */
const CHANGED_RO = new RegExp(
  String.raw`(?:(?:schimb(?:at?|ă)|set(?:at|ează|eaza)|reset(?:at|ează|eaza)|modific(?:at?|ă)|pus|pune)[ \t]+(?:din[ \t]+nou[ \t]+)?parol(?:a|ă)(?:${WORD}){0,4}?|${NOT_IN_A_WORD}parol(?:a|ă)(?:${WORD}){0,4}?[ \t]+(?:schimbat|setat|resetat|modificat)(?:a|ă))[ \t]+(?:în|in|la|pe|cu)[ \t]{1,3}${WRITTEN}`,
  'dgi',
);

/** `cambié la contraseña a x`, `la contraseña se cambió a x`, `he cambiado la contraseña por x`, `pon la contraseña en x`. */
const CHANGED_ES = new RegExp(
  String.raw`(?:(?:cambi|pon|pus|establec|actuali)[a-zéóñ]{0,6}[ \t]+(?:[a-z]{2,8}[ \t]+)?contrase(?:ñ|n)a(?:${WORD}){0,4}?|${NOT_IN_A_WORD}contrase(?:ñ|n)a(?:${WORD}){0,4}?[ \t]+(?:cambi|establec|actuali)[a-zéóñ]{1,6})[ \t]+(?:a|por|en)[ \t]{1,3}${WRITTEN}`,
  'dgi',
);

/** `nimm x als Passwort`, `folosește x ca parolă`, `usa x como contraseña`. */
const GIVEN_ALS = new RegExp(
  String.raw`(?<![A-Za-z0-9_\u00C0-\u024F])(?:nimm|nehmt?|nutzt?|nutze|verwende|benutze|gib|setze?|mit|probier|probiere|versuche?|folose(?:ș|ş|s)te|folosim|pune|setează|seteaza|încearcă|incearca|cu|usar?|utilizar?|prueba|pon|con)[ \t]+${WRITTEN}[ \t]+(?:als|ca|drept|como)(?:[ \t]+[^\s:;,.!?]{1,20}){0,2}?[ \t]+(?:passwort|kennwort|pw|parol(?:a|ă)|contrase(?:ñ|n)a)(?![\w\u00C0-\u024F-])`,
  'dgi',
);

/** A user of a login pair and what stands between it and the password. */
const USER = String.raw`(?=[\w.@+-]{0,63}[A-Za-z])[\w.@+-]{1,64}`;

/** `Zugangsdaten: admin / x`, `datele de logare: admin / x`, `credențiale root:x`. */
const FOREIGN_LOGIN = new RegExp(
  String.raw`(?:zugangsdaten|anmeldedaten|login-?daten|datele?[ \t]{1,20}de[ \t]{1,20}(?:logare|login|acces|conectare|autentificare)|creden(?:ț|ţ|t|c)ial(?:e|es)(?:le)?|identifiants?)(?:${WORD}){0,4}?[ \t]{0,20}:?[ \t]{1,20}${USER}(?:[ \t]{0,20}\/[ \t]{0,20}|:(?!\/\/))${WRITTEN}`,
  'dgi',
);

/** `use admin / x to log in`. */
const USE_LOGIN = new RegExp(
  String.raw`\b(?:use|try|enter|with)[ \t]+${USER}(?:[ \t]*\/[ \t]*|:(?!\/\/))${WRITTEN}(?=[ \t]+(?:to|for|when)[ \t]+(?:the[ \t]+)?(?:log|sign))`,
  'dgi',
);

/** `log in as deploy with x`, `melde dich als deploy mit x an`, `entra como deploy con x`, `intră ca deploy cu x`. */
const LOGIN_WITH = new RegExp(
  String.raw`(?:\b(?:log(?:ged)?[ \t-]?in|sign(?:ed)?[ \t-]?in|connect|ssh)[ \t]{1,20}(?:[ \t]{0,20}(?:in|to|on)${WORD}[ \t]{1,20})?as|(?:melde?|logge?|anmelden|einloggen)(?:[ \t]{1,20}(?:dich|euch|sich))?[ \t]{1,20}als|(?<![A-Za-z0-9_\u00C0-\u024F])(?:entrar?|inicia[ \t]+sesi(?:ó|o)n|con(?:é|e)ctate|accede)[ \t]{1,20}como|(?<![A-Za-z0-9_\u00C0-\u024F])(?:intr(?:ă|a)|(?:loghea|conectea)z(?:ă|a)-te|autentific(?:ă|a)-te)[ \t]{1,20}ca)[ \t]{1,20}${USER}[ \t]{1,20}(?:with|using|and|mit|und|con|y|cu|(?:ș|ş|s)i)[ \t]{1,20}${WRITTEN}`,
  'dgi',
);

/** `the secret is x`, `Geheimnis: x`, `secretul este x`, `el secreto es x`. */
const SECRET_IS = new RegExp(
  String.raw`(?:\b(?:the|my|our|your)[ \t]+(?:[\w-]{1,20}[ \t]+){0,2}secret(?:[ \t]+(?:for|of|on)(?:${WORD}){1,4}?)?[ \t]+(?:is|was)(?:[ \t]+now)?[ \t]*:?|${NOT_IN_A_WORD}geheimnis(?:[ \t]+(?:ist|war|lautet)[ \t]*:?|[ \t]*:)|\bsecretul(?:${WORD}){0,4}?(?:[ \t]+(?:este|e|era)[ \t]*:?|[ \t]*:)|\b(?:el|mi|tu|su|nuestro)[ \t]+secreto(?:${WORD}){0,4}?(?:[ \t]+(?:es|era)[ \t]*:?|[ \t]*:))[ \t]{1,3}${WRITTEN}`,
  'dgi',
);

/** A key or a token named in a sentence, with or without a verb; the value has to look made by a machine (keyValue). */
const KEY_IS = new RegExp(
  String.raw`(?<![\w$.])(?:key|token|schl(?:ü|ue)ssel|cheia|cheie|token(?:ul|-ul)|jeton(?:ul)?)(?:${WORD}){0,6}?(?:[ \t]*[:=]|)[ \t]{1,3}(?:"([^"\s]{16,200})"|'([^'\s]{16,200})'|\x60([^\x60\s]{16,200})\x60|([\w.~+/=-]{16,200})(?=[\s'"\x60,;)}\]>\\]|$))`,
  'dgi',
);

/** `passphrase for the key: correct horse battery staple`, `seed phrase: ...`: words up to the line's end or a quote. */
const PHRASE = new RegExp(
  String.raw`(?:passphrase|mnemonic|(?:seed|recovery|backup|secret)[ \t_-]phrase)["']?(?:${WORD}){0,5}?(?:[ \t]{0,3}(?::=|=(?![=>])|:)|[ \t]+(?:is|was|ist|lautet)[ \t]*:?)[ \t]{0,3}["'\x60]?([^\n\t"'\x60\\]{12,300})(?=[\r\n\t"'\x60\\]|$)`,
  'dgi',
);

/** A variable that holds a secret, by its name's last word. */
const SECRET_VARIABLE =
  '(?:[A-Za-z0-9]{1,30}_){0,6}(?:pass(?:word|wd|phrase)?|pwd?|secret|token|key|credentials?)';
/** Alone on the next line, where the command printed it. */
const NEXT_LINE = String.raw`[ \t]{0,3}(?:\r?\n|\t)([^\s"'\x60\\]{4,200})(?=[ \t]*(?:[\r\n\t"\\]|$))`;
const ECHOED = new RegExp(
  String.raw`\b(?:echo[ \t]+(?:-n[ \t]+)?["']?\$\{?${SECRET_VARIABLE}\}?["']?|printenv[ \t]+${SECRET_VARIABLE})${NEXT_LINE}`,
  'dgi',
);
/** 1Password's `op read "op://vault/item/field"`, but for the fields that hold no secret. */
const OP_READ = new RegExp(
  String.raw`\bop[ \t]+read[ \t]+(?:-n[ \t]+|--no-newline[ \t]+)?(?:"op:\/\/[^"\n]{1,200}?"|'op:\/\/[^'\n]{1,200}?'|op:\/\/[^\s"'\\]{1,200})(?<!\/(?:user(?:name)?|url|website|host(?:name)?|server|port|email|database|region|title)["']?)${NEXT_LINE}`,
  'dgi',
);

/** `API_TOKEN: >-` (or `|`), and the value alone on the next line. */
const YAML_BLOCK =
  /(?<![\w.-])(?:[A-Za-z0-9]{1,30}[_.-]){0,6}(?:pass(?:word|wd|phrase)?|pwd?|secret|token|key|credentials?)["']?:[ \t]{1,3}[|>][+-]?\d?[ \t]{0,3}(?:\r?\n|\t)[ \t]{1,40}([^\s"'\\]{4,200})(?=[ \t]*(?:[\r\n\t"\\]|$))/dgi;

/** A login in JSON whose password is only a `value`: `"username": "svc", "value": "x"`. */
const LOGIN_VALUE =
  /"(?:user(?:name)?|login)"[ \t]{0,3}:[ \t]{0,3}"[^"\n]{1,100}"[ \t]{0,3},\s{0,20}"value"[ \t]{0,3}:[ \t]{0,3}"([^"\n]{4,200})"/dgi;

/** `DB_PASS=word` alone on its line, as an env file has it. After a name in lower case a word is code. */
const ENV_WORD =
  /(?:^|[\n\t"'])[ \t]{0,8}(?:export[ \t]+)?(?:[A-Z0-9]{1,30}_){0,6}(?<=_)PASS(?:WORD|WD)?=([a-z]{4,32})(?=[ \t]*(?:[\r\n\t"\\]|$))/dg;
const PLAIN_VALUE =
  /^(?:true|false|none|null|undefined|required|optional|empty|unset|change(?:me|it|this)|pass(?:word|wd|phrase|wort)?|parola|secret|example|sample|dummy|placeholder|your\w*|postgres|root|admin|user|test\w*|redacted|hidden|masked|removed|string|default|todo|enabled|disabled|prompt|vault|keychain|skip(?:ped)?|failed|passed)$/;
const envWord = (value: string) =>
  !PLAIN_VALUE.test(value) && value !== value.charAt(0).repeat(value.length);

/** The value a flag was given, quoted or bare, as tool-output.ts reads it. */
const FLAG_VALUE = String.raw`(?:'([^'\n]+)'|"([^"\n]+)"|([^\s'"\\]+))`;

/** `gh secret set NAME --body x` (`-b x`), and `echo x | gh secret set NAME`. */
const GH_SECRET = new RegExp(
  String.raw`\bgh${SP}secret${SP}set\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}(?:--body(?:=|[ \t]+)|-b[ \t]*)(?!-)${FLAG_VALUE}`,
  'dg',
);
const GH_SECRET_PIPE = new RegExp(
  String.raw`\b(?:echo|printf)(?:[ \t]+-[neE]{1,3})?(?:[ \t]+(?:'%s(?:\\n)?'|"%s(?:\\n)?"))?[ \t]+${FLAG_VALUE}[ \t]*\|[ \t]*gh[ \t]+secret[ \t]+set\b`,
  'dg',
);

/** Cassandra's `cqlsh host -u user -p x`. */
const CQLSH = new RegExp(
  String.raw`\bcqlsh\b${IN_QUOTED_COMMAND}{0,300}?${BREAK}(?:-p|--password)(?:=|[ \t]*)(?!-)${FLAG_VALUE}`,
  'dg',
);

/** Oracle's `sqlplus user/x@host` (also sqlldr, expdp, impdp and rman). */
const ORACLE = new RegExp(
  String.raw`\b(?:sqlplus|sqlldr|expdp|impdp|rman)(?:64)?\b${IN_QUOTED_COMMAND}{0,100}?[ \t=]["']?[A-Za-z][\w$#]{0,63}\/([^\s@"'\x60/\\]{1,128})@`,
  'dgi',
);

/** Go's data source name: `user:x@tcp(host:3306)/db`. */
const GO_DSN = /(?<![\w.%+-])[\w.%+-]{1,64}:([^\s@"'\x60\\]{1,128})@(?:tcp6?|udp|unix)\(/dg;

/** Composio's API key, which gitleaks has no rule for. */
const COMPOSIO = /(?<![\w-])(ak_[A-Za-z0-9_-]{20})(?![\w-])/dg;

/** PHP's `define('DB_PASSWORD', 'x')`, as a `wp-config.php` has it; group 1 is the name. */
const DEFINED = new RegExp(
  String.raw`\bdefine[ \t]{0,3}\([ \t]{0,3}(?:'(?=${SECRET_VARIABLE}')|"(?=${SECRET_VARIABLE}"))(\w{1,100})["'][ \t]{0,20},[ \t]{0,20}(?:'([^'\n]{1,200})'|"([^"\n]{1,200})")`,
  'dgi',
);
/** A password there, also one that is a word, but none in capitals or of two: that is what a page says. */
const defined = (value: string) =>
  wordyPassword(value) || (/^[a-z]{4,32}$/.test(value) && envWord(value));
/** A key there: typed like a password, or WordPress's 64 characters of any kind. */
const salt = (value: string) =>
  made(value) || (value.length >= 32 && password(value) && /[^\w\s.,'-]/.test(value));

/** `<password>x</password>`, also `<db.password>` and with the value on a line of its own. */
const XML_PASSWORD =
  /<((?:[\w.:-]{0,40}[^\w<>\s]|[\w.:-]{0,40})(?:password|passwd|passphrase))(?:[ \t][^<>\n]{0,100})?>\s{0,40}([^\s<>"\\](?:[^<>"\\\n\t]{0,198}[^\s<>"\\])?)\s{0,40}<\/\1>/dgi;

/** The secret of an `otpauth://` address, which a QR code for a login's second step holds, or an app's export of them all. */
const OTP_ADDRESS =
  /otpauth:\/\/[^\s"'\x60<>\\]{1,300}?[?&;]secret=([A-Za-z2-7]{8,200})|otpauth-migration:\/\/offline\?data=([\w%+/=-]{16,4000})/dgi;

/**
 * The table `vault kv get` prints: `Key` and `Value`, a line of dashes, then a name and its value on
 * each line, two blanks or more apart. What is named as a secret goes whatever it reads as, and of the
 * rest what is typed like a password.
 */
function vaultTable(text: string, add: Add) {
  for (const head of text.matchAll(VAULT_HEAD)) {
    VAULT_ROW.lastIndex = head.index + head[0].length;
    for (let row = VAULT_ROW.exec(text); row; row = VAULT_ROW.exec(text)) {
      addValue(row, 2, 'vault-table', add, SECRET_ROW.test(row[1] ?? '') ? password : made);
    }
  }
}
const VAULT_HEAD = /\bKey[ ]{2,60}Value[ ]{0,60}(?:\r?\n|\t)-{3,60}[ ]{2,60}-{3,60}[ ]{0,60}/dgi;
const VAULT_ROW =
  /(?:\r?\n|\t)([\w./-]{1,100})[ ]{2,100}([^\s"\\]{1,2000})[ ]{0,100}(?=[\r\n\t"\\]|$)/dy;
const SECRET_ROW = new RegExp(`(?:^|[^A-Za-z0-9])${SECRET_VARIABLE}$`, 'i');

/** The lines of a private key whose end is cut off (`head -3 key.pem`); gitleaks takes only a whole one. */
const CUT_KEY =
  /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----[ ]{0,3}((?:(?:\r?\n|\t)[ ]{0,20}[A-Za-z0-9+/]{16,80}={0,2}(?![\w+/=-])){1,200})/dg;

/**
 * Tokens whose length is known, for one that a line break parts (`ghp_...` over two lines, also with
 * a hyphen at the break): only two parts that add up to exactly the token are one. A Stripe key has
 * no one length (`open`): there the second part belongs to it unless it is a word or a number (PLAIN).
 * Listed: the kinds people paste most, One Brain's own key, and those of 64 characters or more,
 * which a terminal wraps.
 */
const WRAPPED: { start: RegExp; whole: RegExp; open?: true }[] = [
  {
    start: /[sr]k_(?:test|live|prod)_/,
    whole: /^[sr]k_(?:test|live|prod)_[a-zA-Z0-9]{10,99}$/,
    open: true,
  },
  { start: /AIza/, whole: /^AIza[\w-]{35}$/ },
  { start: /sk-ant-(?:api03|admin01)-/, whole: /^sk-ant-(?:api03|admin01)-[\w-]{93}AA$/ },
  {
    start: /sk-(?:proj|svcacct|admin)-/,
    whole: /^sk-(?:proj|svcacct|admin)-(?:[\w-]{74}|[\w-]{58})T3BlbkFJ(?:[\w-]{74}|[\w-]{58})$/,
  },
  { start: /gh[pousr]_/, whole: /^gh[pousr]_[A-Za-z0-9]{36}$/ },
  { start: /A[KS]IA/, whole: /^A[KS]IA[A-Z2-7]{16}$/ },
  { start: /npm_/, whole: /^npm_[A-Za-z0-9]{36}$/ },
  { start: /glpat-/, whole: /^glpat-[\w-]{20}$/ },
  { start: /hf_/, whole: /^hf_[A-Za-z]{34}$/ },
  { start: /lin_api_/, whole: /^lin_api_[A-Za-z0-9]{40}$/ },
  { start: /xox[bp]-/, whole: /^xox[bp]-\d{10,13}-\d{10,13}(?:-\d{10,13})?-[A-Za-z0-9]{24,34}$/ },
  {
    start: new RegExp(KEY_PREFIX),
    whole: new RegExp(
      `^${KEY_PREFIX}[0-9A-Za-z]{${KEY_ID_LENGTH}}_[0-9A-Za-z]{${KEY_SECRET_LENGTH}}$`,
    ),
  },
  { start: /do[opr]_v1_/, whole: /^do[opr]_v1_[a-f0-9]{64}$/ },
  { start: /sntryu_/, whole: /^sntryu_[a-f0-9]{64}$/ },
  { start: /xkeysib-/, whole: /^xkeysib-[a-f0-9]{64}-[A-Za-z0-9]{16}$/ },
  { start: /rdme_/, whole: /^rdme_[a-z0-9]{70}$/ },
  { start: /HRKU-AA/, whole: /^HRKU-AA[\w-]{58}$/ },
  { start: /PMAK-/, whole: /^PMAK-[a-fA-F0-9]{24}-[a-fA-F0-9]{34}$/ },
];
const WRAPPING = new RegExp(WRAPPED.map((token) => token.start.source).join('|'));
const PARTS = new RegExp(
  String.raw`(?<![A-Za-z0-9_])((?:${WRAPPING.source})[\w-]{0,200})[ \t]{0,3}(?:\r?\n|\t)[ \t]{0,20}([\w-]{1,200})(?![\w-])`,
  'dg',
);
/** A word as prose writes it, or a number: a line that starts with one after a key says something else. */
const PLAIN = /^(?:[A-Z]?[a-z]+|[A-Z]+|\d+)$/;

function wrapped(text: string, add: Add) {
  for (const m of text.matchAll(PARTS)) {
    const [first, second] = [m.indices?.[1], m.indices?.[2]];
    if (!first || !second) continue;
    const start = m[1] ?? '';
    const rest = m[2] ?? '';
    const isOne = [start + rest, start.replace(/-$/, '') + rest].some((token) =>
      WRAPPED.some(({ whole, open }) => whole.test(token) && !(open && PLAIN.test(rest))),
    );
    if (!isOne) continue;
    add(first[0], first[1], 'wrapped-token');
    add(second[0], second[1], 'wrapped-token');
  }
}

/**
 * What an algorithm, a version, a unit or a variable is called: a digit in it makes no password.
 * Each part can be read one way only, so a long word costs one pass: `(?:[-_./][\w.]+)*` and
 * `(?:[.-]\d+)+[\w.-]*`, which say the same, can split `v0-.....` in more ways than it has letters.
 */
const TECH =
  /^(?:(?:sha|md|[hre]s|aes|utf|base|oauth|argon|pbkdf|bcrypt|scrypt|x|k|s|ed|ec|rsa|tls|ssl|ssh|http|ipv|v|web|step|phase|version|level|option|line|page|part|tier|port|mfa|totp|2fa)[-_]?\d+(?:id|[id])?(?:[-_./][\w.](?:[\w.]|[-/][\w.])*)?|\d+[a-z]{1,8}|\d+-[\p{L}-]+|v?\d+[.-]\d[\w.-]*|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/iu;
/** Lower-case words, joined, with a number at the end: `node-20`, `id_ed25519`, `my-app-2`, `uid=1001`. */
const NUMBERED = /^[a-z]+(?:[-_.][a-z]+)*[-_.=]?\d{1,5}$/;
/** Words of any language, joined: `întreabă-l`. typedPassword knows the ASCII ones. */
const JOINED_WORDS = /^\p{L}+(?:[-'’._/]\p{L}+)*$/u;

/** Typed like a password (typedPassword), and no ticket, date, algorithm, version, unit or variable. */
function said(value: string): boolean {
  const core = coreOf(value);
  return (
    typedPassword(value) &&
    /[\p{L}]/u.test(core) &&
    !TICKET.test(core) &&
    !DATE_VALUE.test(core) &&
    !JOINED_WORDS.test(core) &&
    !(TECH.test(core) && !/[a-z][A-Z]/.test(core))
  );
}

/** The same where any word may stand: also a digit or a symbol that no word has, and no numbered word. */
const made = (value: string) => {
  const core = coreOf(value);
  return said(value) && /[\d!#$%&*+=?@^~|]/.test(core) && !NUMBERED.test(core);
};

/** What a command printed: one value, no number, path or word. */
const printed = (value: string) =>
  wordyPassword(value) && !NUMBER.test(value) && !pathOrFile(value);

/** 16 characters or more in both cases with digits that change every two or so: made by a machine. */
function keyValue(value: string): boolean {
  if (!/[a-z]/.test(value) || !/[A-Z]/.test(value) || !/\d/.test(value)) return false;
  const runs = value.match(/[A-Z]?[a-z]+|[A-Z]+|\d+/g) ?? [];
  const chars = runs.reduce((sum, run) => sum + run.length, 0);
  return password(value) && !pathOrFile(value) && chars >= 14 && chars / runs.length < 2.5;
}

/** Words that a passphrase has none of and a sentence about one has. */
const SENTENCE =
  /^(?:the|a|an|is|are|was|be|to|for|of|and|or|in|on|at|by|as|with|from|your|my|our|you|it|this|that|not|no|must|should|can|will|has|have|if|when|which|please|enter|required?|der|die|das|ist|und|für|mit|ein|eine|nicht|este|sunt|pentru|cu|nu|si|și)$/i;
/** Four words or more, or three with a number among them, and no word of a sentence. */
function phrase(value: string): boolean {
  const words = value.trim().split(/[ ]+/);
  const hasNumber = /\d/.test(value);
  if (words.length < (hasNumber ? 3 : 4) || words.length > 26) return false;
  return words.every(
    (word) => /^(?:[\p{L}\d]{2,16}|\d)[.!?]?$/u.test(word) && !SENTENCE.test(word),
  );
}
