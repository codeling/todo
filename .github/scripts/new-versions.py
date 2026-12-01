#!/usr/bin/env python3
"""Opens an issue when a newer stable version line (major.minor) of the PHP, MariaDB or MySQL image
exists than the one in use. Dependabot only proposes patch updates of these images (dependabot.yml)
and says nothing about the others.

Run by .github/workflows/new-versions.yml (needs GH_TOKEN and GH_REPO for the issue). Locally:
  python3 .github/scripts/new-versions.py --dry-run
Only stable releases count: tags of the form 8.5.12 (or 8.5.12-apache), no alpha/beta/RC or variants.
An issue is opened once for each set of newest versions (it is found again by the marker in its body,
also when it has been closed)."""
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..')

# image, file with the version in use, pattern of the version in that file, pattern of the stable tags
IMAGES = [
    ('php', 'Dockerfile', r'^FROM php:(\d+\.\d+\.\d+)-apache', r'(\d+\.\d+\.\d+)-apache'),
    ('mariadb', 'compose.yaml', r'image: mariadb:(\d+\.\d+\.\d+)', r'(\d+\.\d+\.\d+)'),
    ('mysql', '.github/dependabot/mysql/compose.yaml', r'image: mysql:(\d+\.\d+\.\d+)', r'(\d+\.\d+\.\d+)'),
]


def key(version):
    return tuple(int(n) for n in version.split('.'))


def fetch(url, token=None, attempts=4):
    request = urllib.request.Request(url)
    if token:
        request.add_header('Authorization', 'Bearer ' + token)
    for attempt in range(attempts):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code != 429 or attempt == attempts - 1:
                raise
            time.sleep(10 * (attempt + 1))


def stable_versions(image, tag_pattern):
    token = fetch('https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/%s:pull' % image)['token']
    tags = fetch('https://registry-1.docker.io/v2/library/%s/tags/list?n=10000' % image, token)['tags']
    return sorted({m.group(1) for m in (re.fullmatch(tag_pattern, t) for t in tags) if m}, key=key)


def newer_lines(image, used, tag_pattern):
    """{ 'major.minor': newest stable version of it } for the lines newer than the one in use"""
    line = key(used)[:2]
    newest = {}
    for version in stable_versions(image, tag_pattern):
        if key(version)[:2] > line:
            newest['.'.join(version.split('.')[:2])] = version  # (ascending: the last one of a line stays)
    return newest


def used_version(path, pattern):
    with open(os.path.join(ROOT, path), encoding='utf-8') as f:
        match = re.search(pattern, f.read(), re.M)
    if not match:
        sys.exit('no version of the image found in ' + path)
    return match.group(1)


def main():
    dry_run = '--dry-run' in sys.argv
    found = {}
    for image, path, used_pattern, tag_pattern in IMAGES:
        used = used_version(path, used_pattern)
        found[image] = (used, newer_lines(image, used, tag_pattern))
        print('%s: in use %s, newer lines: %s' % (image, used, ', '.join(found[image][1].values()) or 'none'))
    changed = {image: lines for image, (used, lines) in found.items() if lines}
    if not changed:
        return
    # (the newest line of each image: a new issue only when one of them changes)
    marker = 'new-versions: ' + ' '.join('%s=%s' % (image, max(lines, key=key)) for image, lines in changed.items())
    title = 'New stable versions: ' + ', '.join('%s %s' % (image, lines[max(lines, key=key)]) for image, lines in changed.items())
    body = ['Stable versions newer than the ones in use. Dependabot only proposes patch updates of these images, so they are changed by hand',
            '(`Dockerfile`, `compose.yaml`, `.github/dependabot/mysql/compose.yaml` and `tests.yml`, see "Dependency updates" in README.md).', '']
    for image, lines in changed.items():
        body.append('* **%s**, in use %s: %s' % (image, found[image][0], ', '.join(lines[line] for line in sorted(lines, key=key))))
    body += ['', 'Not every line is meant to stay: MariaDB and MySQL also publish short-lived (rolling, innovation) releases, '
             'only the long-term ones are worth moving to.', '', '<!-- %s -->' % marker]
    print('\n'.join(['', title] + body))
    if dry_run:
        return
    existing = json.loads(subprocess.check_output(['gh', 'issue', 'list', '--state', 'all', '--limit', '200', '--json', 'body']))
    if any(('<!-- %s -->' % marker) in (issue['body'] or '') for issue in existing):
        print('already reported')
        return
    subprocess.run(['gh', 'issue', 'create', '--title', title, '--body', '\n'.join(body)], check=True)


if __name__ == '__main__':
    main()
