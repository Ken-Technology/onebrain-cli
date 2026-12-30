// A `docker` for the tests of `onebrain server` that only writes down how it was called. Volumes it does
// keep, in `volumes`: the lock's (server/lock.ts) as a file with its label, and the data's as a folder,
// in which the scripts of server/servers.ts really run. None of that is written down.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll } from 'vitest';

export const GB = 1024 ** 3;
export const PAGE = 'http://localhost:8787/admin/enter/page-secret';
export const CONNECT = 'http://localhost:8787/join#connect-secret';

// What it answers is in answers.json: a list of [pattern of the arguments, answer], first match wins.
// A script in the volume that is to fail does nothing then, unless it is `late`: Docker did it and
// failed to say so.
// `silent` is whether the server's Postgres would send nothing to the backup at that moment.
//
// One that hangs ends with whoever started it, when the test's folder is gone, and after 5 minutes: a
// test run that is killed takes nothing with it. Its parent is asked for first of all: a test kills it
// as soon as the call is written down.
//
// It is a Perl script, with nothing but what Perl itself brings: a restore starts some 40 of them, the
// tests of server-restore-switch.test.ts 3,972, and Node took 68 ms to start each one, 266 of that
// file's 374 seconds. Perl takes 4 ms (measured on the dev server, DEV-35565). A pattern is written as
// for JavaScript, as before: `$` is the end of the arguments, and not a line's end before it.
const SCRIPT = String.raw`
use strict;
$| = 1;
my $parent = getppid();
my @args = @ARGV;
(my $dir = $0) =~ s{/[^/]*$}{};
my $line = join(' ', @args);
my $DATA = "$dir/volumes/onebrain_pgdata";

sub slurp {
  my ($file) = @_;
  open(my $in, '<', $file) or return undef;
  local $/;
  my $text = <$in>;
  close($in);
  return defined $text ? $text : '';
}
# In one write: several of these append to calls.jsonl at once.
sub spill {
  my ($file, $text, $mode) = @_;
  open(my $out, $mode || '>', $file) or die "$file: $!\n";
  syswrite($out, $text) if length $text;
  close($out);
}
sub folder {
  my ($path) = @_;
  my $at = '';
  for my $part (split m{/}, $path) {
    $at .= "$part/";
    mkdir $at unless -d $at;
  }
  -d $path or die "$path: $!\n";
}
sub remove {
  my ($path) = @_;
  if (-d $path && !-l $path) {
    opendir(my $all, $path) or die "$path: $!\n";
    my @names = grep { $_ ne '.' && $_ ne '..' } readdir($all);
    closedir($all);
    remove("$path/$_") for @names;
    rmdir($path) or die "$path: $!\n";
  } else {
    unlink($path) or die "$path: $!\n";
  }
}
sub at {
  my ($flag, $last) = @_;
  my $found = -1;
  for my $i (0 .. $#args) {
    next if $args[$i] ne $flag;
    $found = $i;
    last unless $last;
  }
  return $found;
}

# JSON, as much of it as answers.json and calls.jsonl hold.
my %ESCAPED = (b => "\b", f => "\f", n => "\n", r => "\r", t => "\t");
sub bytes {
  my ($n) = @_;
  return chr($n) if $n < 0x80;
  return chr(0xC0 | ($n >> 6)) . chr(0x80 | ($n & 0x3F)) if $n < 0x800;
  return chr(0xE0 | ($n >> 12)) . chr(0x80 | (($n >> 6) & 0x3F)) . chr(0x80 | ($n & 0x3F));
}
my $json;
sub value {
  $json =~ /\G\s*/gc;
  if ($json =~ /\G\[/gc) {
    my @list;
    return \@list if $json =~ /\G\s*\]/gc;
    while (1) {
      push @list, value();
      next if $json =~ /\G\s*,/gc;
      $json =~ /\G\s*\]/gc or die "answers.json is not JSON\n";
      return \@list;
    }
  }
  if ($json =~ /\G\{/gc) {
    my %map;
    return \%map if $json =~ /\G\s*\}/gc;
    while (1) {
      my $key = value();
      $json =~ /\G\s*:/gc or die "answers.json is not JSON\n";
      $map{$key} = value();
      next if $json =~ /\G\s*,/gc;
      $json =~ /\G\s*\}/gc or die "answers.json is not JSON\n";
      return \%map;
    }
  }
  if ($json =~ /\G"([^"\\]*(?:\\.[^"\\]*)*)"/gcs) {
    my $text = $1;
    $text =~ s/\\(?:u([0-9a-fA-F]{4})|(.))/defined $1 ? bytes(hex $1) : exists $ESCAPED{$2} ? $ESCAPED{$2} : $2/ges;
    return $text;
  }
  return $1 eq 'true' ? 1 : $1 eq 'false' ? 0 : undef if $json =~ /\G(true|false|null)/gc;
  return 0 + $1 if $json =~ /\G(-?[0-9][0-9.eE+-]*)/gc;
  die "answers.json is not JSON\n";
}
sub quoted {
  my ($text) = @_;
  $text =~ s/(["\\])/\\$1/g;
  $text =~ s/\n/\\n/g;
  $text =~ s/([\x00-\x1f])/sprintf('\\u%04x', ord $1)/ge;
  return '"' . $text . '"';
}
# An answer has texts in out and err, a number in code, and yes or no in the rest.
sub answered {
  my ($answer) = @_;
  my @parts;
  for my $key (sort keys %$answer) {
    my $is = $answer->{$key};
    my $text = !defined $is ? 'null'
      : $key eq 'out' || $key eq 'err' ? quoted($is)
      : $key eq 'code' ? 0 + $is
      : $is ? 'true' : 'false';
    push @parts, quoted($key) . ':' . $text;
  }
  return '{' . join(',', @parts) . '}';
}
# A pattern of JavaScript for Perl, whose $ is also the place before a last line's end.
sub pattern {
  my ($js) = @_;
  my ($perl, $class) = ('', 0);
  while ($js =~ /\G(\\.|[^\\])/gcs) {
    my $one = $1;
    if (length($one) == 2) { $perl .= $one }
    elsif ($class) { $class = 0 if $one eq ']'; $perl .= $one }
    elsif ($one eq '[') { $class = 1; $perl .= $one }
    else { $perl .= $one eq '$' ? '\z' : $one }
  }
  return $perl;
}

$json = slurp("$dir/answers.json");
defined $json or die "$dir/answers.json: $!\n";
my $answers = value();
my $found;
for my $one (@$answers) {
  my $match = pattern($one->[0]);
  next unless $line =~ /(?:$match)/;
  $found = $one;
  last;
}
my $answer = $found && defined $found->[1] ? $found->[1] : {};
my $spent = !$answer->{once};
sub spend {
  return if $spent;
  $spent = 1;
  my @left = grep { $_ != $found } @$answers;
  spill("$dir/answers.json", '[' . join(',', map { '[' . quoted($_->[0]) . ',' . answered($_->[1]) . ']' } @left) . ']');
}
my $code = 0;
sub reply {
  my ($said) = @_;
  spend();
  print STDOUT $said->{out} if defined $said->{out};
  print STDERR $said->{err} if defined $said->{err};
  $code = $said->{code} || 0;
}

my $first = @args ? $args[0] : '';
my $name = @args ? $args[-1] : '';
my $own = $first eq 'volume' && $name =~ /^onebrain_(run|pgdata)/;
my $network = at('--network') >= 0;
if ($answer->{code} && !$answer->{late} && ($own || $network || $first eq 'image')) {
  reply($answer);
} elsif ($own) {
  my $volume = "$dir/volumes/$name";
  my $file = $name eq 'onebrain_pgdata' ? "$volume.label" : $volume;
  my $what = defined $args[1] ? $args[1] : '';
  folder("$dir/volumes");
  my $done = eval {
    if ($what eq 'inspect') {
      my $label = slurp($file);
      defined $label or die "\n";
      print STDOUT $label;
    }
    if ($what eq 'rm') {
      unlink($file) or die "\n";
      remove($volume) if $file ne $volume;
    }
    if ($what eq 'create') {
      my $whole = "$volume.$$";
      (my $label = $args[at('--label', 1) + 1]) =~ s/^[^=]+=//;
      spill($whole, $label);
      folder($volume) if $file ne $volume;
      link($whole, $file); # the first one has the name, and the others get no error
      unlink($whole) or die "\n";
    }
    1;
  };
  reply({ err => "Error response from daemon: get $name: no such volume\n", code => 1 }) unless $done;
} elsif ($first eq 'image') {
  # every image is here
} elsif ($first eq 'run' && $network) {
  my ($script, @rest) = @args[at('-euc') + 1 .. $#args];
  $script =~ s/^cd .*/cd $DATA/;
  my $errors = "$dir/.stderr.$$";
  my $child = open(my $from, '-|');
  defined $child or die "fork: $!\n";
  if (!$child) {
    open(STDIN, '<', '/dev/null');
    open(STDERR, '>', $errors);
    %ENV = (PATH => "$dir/tools:/usr/bin:/bin");
    exec('/bin/sh', '-euc', $script, @rest) or exit 127;
  }
  my $out = do { local $/; <$from> };
  close($from);
  my $status = $? >> 8;
  my $err = slurp($errors);
  unlink($errors);
  reply($answer->{late} ? $answer : { out => $out, err => $err, code => $status });
} else {
  my @env = sort grep { /^(COMPOSE_|ONEBRAIN_)/ } keys %ENV;
  my $silent = 0;
  if (at('--file') >= 0) {
    my $file = $args[at('--file') + 1];
    my $compose = slurp($file);
    if (!defined $compose) {
      print STDERR "$file: $!\n";
      exit 1;
    }
    $silent = $compose =~ /archive_command=false$/m ? 1 : 0;
    # Caddy has the port of this machine that compose.yml gives it, unless a test answers otherwise.
    if (!$found && $line =~ / port caddy 80$/ && $compose =~ /- "(127\.0\.0\.1:\d+):80"/) {
      $answer = { out => "$1\n" };
    }
  }
  spend(); # first: a test that waits for this call then puts other answers there
  spill("$dir/calls.jsonl", '{"args":[' . join(',', map { quoted($_) } @args) . '],"env":[' . join(',', map { quoted($_) } @env)
    . '],"silent":' . ($silent ? 'true' : 'false') . ',"pid":' . $$ . "}\n", '>>');
  # What pgBackRest leaves in the volume, and Postgres once it has read the stream and stopped.
  if (grep { index($_, '--set=') == 0 } @args) {
    my $data = "$DATA/" . $args[at('-euc') + 2];
    my $given = sub {
      my ($flag, $setting) = @_;
      return map { "$setting = '" . substr($_, length $flag) . "'" } grep { index($_, $flag) == 0 } @args;
    };
    folder($data);
    spill("$data/PG_VERSION", '17');
    spill("$data/control", "Database system identifier:           7\nLatest checkpoint's TimeLineID:       2\nTime of latest checkpoint:            Fri Dec 25 11:30:00 2026\n");
    spill("$data/postgresql.auto.conf", join("\n",
      $given->('--target=', 'recovery_target_time'),
      $given->('--target-action=', 'recovery_target_action'),
      $given->('--target-timeline=', 'recovery_target_timeline'),
      ''));
  }
  reply($answer);
  if ($answer->{hangs}) {
    my $end = time + 300;
    while (1) {
      select(undef, undef, undef, 0.1);
      exit($code) if getppid() != $parent || !-e $0 || time > $end;
    }
  }
}
exit($code);
`;

/** Perl by its whole path: the fake's own PATH is a folder of the test alone. */
function perl(): string {
  const found = (process.env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((folder) => join(folder, 'perl'))
    .find((file) => existsSync(file));
  // The tests that start it are skipped on Windows: only its text is read there.
  if (!found && process.platform !== 'win32') {
    throw new Error('The docker of these tests is a Perl script, and no perl is on PATH.');
  }
  return found ?? 'perl';
}
export const FAKE = `#!${perl()}${SCRIPT}`;

/**
 * Ends every stand-in of this test file that still runs, by its PID. One that hangs ends by itself, but only
 * while it runs its own lines: those in Node stopped for good before the first one where a machine was out of
 * threads, and stayed (DEV-32571). So `ps` is asked, and not what they wrote down. No other run's is meant:
 * each file has a temp folder of its own (temp.ts), and its stand-ins lie in there.
 */
export function endStandIns(): number[] {
  const { stdout } = spawnSync('ps', ['-e', '-ww', '-o', 'pid=', '-o', 'args='], {
    encoding: 'utf8',
    maxBuffer: 1024 ** 3,
  });
  const pids: number[] = [];
  for (const [, pid, args = ''] of (stdout ?? '').matchAll(/^ *(\d+) (.*)$/gm)) {
    const [, script = ''] = args.split(' ');
    if (!script.startsWith(`${tmpdir()}/`) || !script.endsWith('/bin/docker')) continue;
    try {
      process.kill(Number(pid), 'SIGKILL');
      pids.push(Number(pid));
    } catch {} // it ended in between
  }
  return pids;
}
afterAll(() => {
  endStandIns();
});

/**
 * The `pg_controldata` of the Postgres image, for data that a test made: it prints the file `control`.
 */
export const CONTROL = '#!/bin/sh\ncat "$1/control"\n';
export type Answer = {
  out?: string;
  err?: string;
  code?: number;
  once?: true;
  late?: true;
  hangs?: boolean;
};
export const cap = (enabled: boolean, monthlyCapCents: number, capChosen = false): Answer => ({
  out: `${JSON.stringify({ enabled, monthlyCapCents, capChosen })}\n`,
});
/** A key of these tests alone, in the shape of One Brain's: its id is the letter, twelve times. */
const key = (letter: string) => `ob_${letter.repeat(12)}_${'s'.repeat(32)}`;
/** What orchestration-setup.ts prints when it made keys. */
export const PULSE_KEYS = {
  made: true,
  workspace: 'acme-inc',
  keys: { linear: key('l'), pages: key('p') },
};
export const WELL: [string, Answer][] = [
  ['^compose version', { out: '2.40.0\n' }],
  ['^info', { out: `${8 * GB} /var/lib/docker\n` }],
  ['bootstrap\\.ts', { out: '{"ownerPrincipalId":"admin-id"}\n' }],
  ['loop-setup\\.ts.*--on', cap(true, 500)],
  ['loop-setup\\.ts', cap(false, 500)],
  ['orchestration-setup\\.ts.*--off', { out: '{"made":false,"left":0}\n' }],
  ['orchestration-setup\\.ts.*--have', { out: '{"made":false}\n' }],
  ['orchestration-setup\\.ts', { out: `${JSON.stringify(PULSE_KEYS)}\n` }],
  ['--kind=connect', { out: `${CONNECT}\n` }],
  ['--kind=page', { out: `${PAGE}\n` }],
];
