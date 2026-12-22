#!/usr/bin/env python3
"""Check tracked source without printing potentially private matching text."""
import argparse
import hashlib
import ipaddress
import os
import pathlib
import re
import subprocess
import sys


PRIVATE_DIRECTORIES = {'.local', '.planning', '.private', '.impeccable', 'node_modules', '.next', 'deploy'}
PRIVATE_DOCUMENTS = {
    'docs/PROJECT-STATUS.md', 'docs/RELEASE-READINESS.md',
    'docs/DEPENDENCY-REVIEW.md', 'docs/CONTACT-TIMING-HANDOFF.md',
    'docs/TRANSPORT-HANDOFF.md', 'docs/LAUNCH.md',
}
TEXT_RULES = {
    'operator record': re.compile(r'(?i)owner (?:authorized|confirmed|selected|decision)|approval[ ]received'),
    'chat export marker': re.compile(r'<(?:send_user_message_question_reply|external_codex_apps|app-context|environment_context)[\s>]'),
    'installation path': re.compile(r'(?i)/(?:home|Users)/[^\s/"`]+/(?:Projects|Documents|Desktop)/|(?<![a-z])[A-Z]:\\(?:Users|Projects|Lab)\\'),
    'lab node identifier': re.compile(r'(?i)\b(?:pve|ct)\d{2,4}\b|\bpve[12]\b'),
}
IPV4 = re.compile(r'(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])')
IPV6 = re.compile(r'(?<![\w:])[0-9a-fA-F:]{0,4}(?::[0-9a-fA-F]{0,4}){2,}(?![\w:])')
URL_HOST = re.compile(r'(?i)\b(?:https?|wss?|postgres(?:ql)?|ssh|sftp)://(?:[^@/\s]+@)?([a-z0-9][a-z0-9.-]*)')
ENV_HOST = re.compile(r'^\s*(?:[A-Z][A-Z0-9_]*_)?(?:HOST|HOSTNAME)\s*=\s*["\']?([a-zA-Z0-9][a-zA-Z0-9.-]*)')
# Documentation uses relative endpoints. Review a new external destination before
# adding it here, including any link in image metadata or downloadable examples.
PUBLIC_LINK_HOSTS = {
    'github.com', 'openagentbridge.org', 'docs.openagentbridge.org',
    'modelcontextprotocol.io', 'www.w3.org', 'scripts.sil.org',
}
GUIDE_EXTENSIONS = {'.md', '.mdx', '.html', '.svg', '.vtt', '.rst'}

# Exact, previously published examples with generic addresses or paths. Only
# these immutable versions in ancestor trees qualify for the old guide rules.
# The index, branch tip and every changed file use the current rules.
HISTORICAL_EXAMPLES = {
    '.env.example': {
        'e851ce5019f5ccfc485c36e2e12691991a44d5b47dc44fab24f4ddc18a0d4dde',
    },
    'README.md': {
        '0fc8cfeb78052cf0a4a307e395004c9c4911f1a7a5a595c2d82751dca544ce05',
        '4c3dfe5c65d6f7bac2926450c3d28f05b44cf663486fa529d44f3da8c11fc8d0',
        '54ec226962c1c81049833044d3b3008313ea38e4b5e4e9a49190fe0acc0e6ce8',
        '6fd4e0e6a2e6790b557c48771482f1e810d0875ddd3d07eb8d85192b69ca363a',
        '99b0ad3aab7df64dd7a087ca8865193bc3446181acd2ce2f432e583310bd06dd',
    },
    'docs/INSTALLATION.md': {
        '6406a34fb60842a1fafb1ab77e14c17064fa106399a4f2fa26cb72388117be18',
        '8b5ff73e395b6ae3a40cc7eb39ddb38d1f58cf9d93b5ef6101dafcd87a9969de',
        'd10a05afc77e5890cff72e6cd117b807257dccc684e0a959843f134109e55e9b',
    },
    'docs/MCP-HTTP.md': {
        '25291b5d58ce2ff8629c58641b53b27de1e7192dc15006b1d53b3ecbd3a253a7',
    },
    'docs/RUNTIME-EVENTS.md': {
        '2e9e70dcecb90be4b3b6ad389e3b9c7356ccdcee9bfec9e1dd778c98770ab22b',
    },
    'docs/T3-INTEGRATION.md': {
        '7ba1bb3b485e89981e45ff7a56737ecab5615b954632a1cff4bb221209033794',
    },
    'docs/TROUBLESHOOTING.md': {
        '495dc6ad1908cf9a95041fa26a47f8dd602ffe0cc0624ffe73eebad9aed43c9d',
        '8a154d86bc0906fdd8d7fc78147ff69819895a02364a5d0984bd337fe41bbb8b',
    },
    'helpers/README.md': {
        'b0a42320974c6dee1bd202f23aed91035eccd25c495c911e1f68acb44834af8c',
    },
}

ABSOLUTE_PATH = re.compile(r'(?i)(?<![a-z])[A-Z]:\\[a-z0-9_ .-]+\\|/(?:home|Users)/[^/\s]+/')
LOCAL_HOST = re.compile(
    r'(?i)\blocalhost\b|\b[a-z0-9-]+\.(?:corp|home|internal|lan|local|localdomain)\b'
)
CONTACT_OR_CREDENTIAL = re.compile(
    r'(?i)\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|BEGIN (?:[A-Z]+ )?PRIVATE KEY'
    r'|\b(?:oab_[\da-f-]{36}\.[\w-]+|ghp_\w{20,}|github_pat_\w{20,})'
)
EXAMPLE_NETWORKS = tuple(ipaddress.ip_network(n) for n in (
    '127.0.0.0/8', '192.0.2.0/24', '198.51.100.0/24', '203.0.113.0/24',
))
# Exact fixtures exercise private-LAN boundaries and remote-origin rejection.
# Do not exempt entire test files from checking.
TEST_ADDRESSES = {
    'tests/owner-auth.test.ts': {
        '10.0.0.2', '172.16.0.2', '172.31.255.254', '192.168.50.10',
        '172.15.0.1', '172.32.0.1', '192.169.0.1', '8.8.8.8', '192.168.1.1',
    },
    'tests/quiet-session.test.ts': {'192.168.50.10', '8.8.8.8'},
}
TEST_ADDRESSES['scripts/check-public-source.py'] = set().union(*TEST_ADDRESSES.values())


def private_hostname(host):
    return host.lower().rstrip('.') not in PUBLIC_LINK_HOSTS


def check_file(name, data, *, strict_guides=True, private_terms=()):
    """Return file, line and reason only; never return matching values."""
    path = pathlib.PurePosixPath(name)
    if any(term in name.casefold() for term in private_terms):
        return [('<redacted path>', 0, 'locally configured private term')]
    findings = []
    private_path = (
        bool(set(path.parts) & PRIVATE_DIRECTORIES)
        or name in PRIVATE_DOCUMENTS
        or name.startswith(('docs/development/', 'docs/design/'))
        or (path.name.startswith('.env') and name != '.env.example')
        or path.suffix.lower() in {'.dump', '.sqlite', '.sqlite3', '.db', '.log', '.zip',
                                   '.tar', '.tgz', '.gz', '.7z', '.bundle', '.pem', '.key', '.p12', '.pfx'}
        or path.name in {'bridge.config.json', 'control.json', 'fixture.json'}
    )
    if private_path:
        findings.append((name, 0, 'private file'))
    public_guide = strict_guides and (
        path.suffix.lower() in GUIDE_EXTENSIONS or name == '.env.example'
        or (name.startswith(('public/', 'docs/')) and path.suffix.lower() == '.json'
            and name != 'docs/dependency-licenses.json')
    )
    if b'\0' in data[:8000]:
        if public_guide:
            findings.append((name, 0, 'unexpected binary guide'))
        return findings
    for number, line in enumerate(data.decode('utf-8', errors='replace').splitlines(), 1):
        for reason, pattern in TEXT_RULES.items():
            if pattern.search(line):
                findings.append((name, number, reason))
        if any(term in line.casefold() for term in private_terms):
            findings.append((name, number, 'locally configured private term'))
        if public_guide:
            if CONTACT_OR_CREDENTIAL.search(line):
                findings.append((name, number, 'contact or credential in public guide'))
            if ABSOLUTE_PATH.search(line):
                findings.append((name, number, 'personal or installation path in guide'))
            hosts = URL_HOST.findall(line)
            if name == '.env.example':
                hosts.extend(ENV_HOST.findall(line))
                if re.search(r'^\s*(?:export\s+)?[A-Z_][A-Z_0-9]*\s*=\s*[^\s#]', line):
                    findings.append((name, number, 'populated example setting'))
            if LOCAL_HOST.search(line) or any(private_hostname(host) for host in hosts):
                findings.append((name, number, 'deployment hostname in public guide'))
        candidates = list(IPV4.finditer(line))
        if public_guide:
            candidates.extend(IPV6.finditer(line))
        for match in candidates:
            try:
                address = ipaddress.ip_address(match.group())
            except ValueError:
                continue
            if public_guide:
                findings.append((name, number, 'IP literal in public guide'))
                continue
            if address.is_unspecified or any(address in network for network in EXAMPLE_NETWORKS):
                continue
            if str(address) in TEST_ADDRESSES.get(name, set()):
                continue
            findings.append((name, number, 'non-example IP address'))
    return findings


def git(root, *args):
    return subprocess.check_output(['git', *args], cwd=root, stderr=subprocess.PIPE)


def check_entries(root, entries, cache, *, historical=False, private_terms=()):
    findings = []
    for mode, blob, name in entries:
        if mode not in {'100644', '100755'}:
            findings.append((name, 0, 'tracked link or submodule needs review'))
            continue
        if blob not in cache:
            cache[blob] = git(root, 'cat-file', 'blob', blob)
        reviewed = historical and name in HISTORICAL_EXAMPLES and (
            hashlib.sha256(cache[blob]).hexdigest() in HISTORICAL_EXAMPLES[name]
        )
        findings.extend(check_file(name, cache[blob], strict_guides=not reviewed,
                                   private_terms=private_terms))
    return findings


def staged_entries(root):
    entries = []
    for record in filter(None, git(root, 'ls-files', '--stage', '-z').split(b'\0')):
        metadata, name = record.split(b'\t', 1)
        mode, blob, stage = metadata.decode().split()
        if stage != '0':
            raise ValueError('Resolve the staged merge conflict before publishing.')
        entries.append((mode, blob, name.decode('utf-8', errors='replace')))
    return entries


def tree_entries(root, trees):
    entries = set()
    for tree in trees:
        for record in filter(None, git(root, 'ls-tree', '-r', '-z', tree).split(b'\0')):
            metadata, name = record.split(b'\t', 1)
            mode, kind, blob = metadata.decode().split()
            entries.add((mode, blob, name.decode('utf-8', errors='replace')))
    return sorted(entries)


def check_history(root, revision, private_terms=()):
    # Fixture exemptions depend on the path, so inspect unique path/blob pairs.
    revision = git(root, 'rev-parse', '--verify', revision + '^{commit}').decode().strip()
    tip_tree = git(root, 'rev-parse', revision + '^{tree}').decode().strip()
    trees = set(git(root, 'log', '--format=%T', revision).decode().splitlines())
    tip_entries = tree_entries(root, [tip_tree])
    older_entries = set(tree_entries(root, trees - {tip_tree})) - set(tip_entries)
    cache = {}
    findings = check_file('<commit messages>', git(root, 'log', '--format=%B', revision),
                          private_terms=private_terms)
    findings.extend(check_entries(root, sorted(older_entries), cache, historical=True,
                                  private_terms=private_terms))
    findings.extend(check_entries(root, tip_entries, cache, private_terms=private_terms))
    return findings


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--staged', action='store_true', help='Inspect the index, including staged additions.')
    mode.add_argument('--history', metavar='REVISION', help='Inspect all files reachable from this commit.')
    args = parser.parse_args(argv)
    private_terms = tuple(term.strip().casefold() for term in
                          os.environ.get('OPEN_AGENT_BRIDGE_PRIVATE_TERMS', '').splitlines()
                          if term.strip())
    root = pathlib.Path(subprocess.check_output(['git', 'rev-parse', '--show-toplevel'], text=True).strip())
    if args.staged or args.history:
        try:
            findings = (check_history(root, args.history, private_terms) if args.history
                        else check_entries(root, staged_entries(root), {}, private_terms=private_terms))
        except (subprocess.CalledProcessError, ValueError):
            print('Cannot verify the Git index or history. Publishing is blocked.', file=sys.stderr)
            return 1
        return report(findings, 'Git history' if args.history else 'Git index')
    names = subprocess.check_output(['git', 'ls-files', '-z'], cwd=root).decode().split('\0')
    findings = []
    count = 0
    for name in filter(None, names):
        file = root / name
        if file.is_symlink():
            findings.append((name, 0, 'tracked symbolic link needs review'))
        elif not file.is_file():
            findings.append((name, 0, 'tracked file missing'))
        else:
            findings.extend(check_file(name, file.read_bytes(), private_terms=private_terms))
        count += 1
    return report(findings, f'{count} tracked files')


def report(findings, scope):
    for name, line, reason in sorted(set(findings)):
        print(f'{name}:{line}: {reason}', file=sys.stderr)
    if findings:
        print('Public source privacy check failed. Review locally; do not publish matching text.', file=sys.stderr)
        return 1
    print(f'Public source privacy check passed for {scope}. Review images and prose separately.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
