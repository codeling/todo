#!/usr/bin/env python3
"""Checks that the versions which Dependabot and the tests use agree: Dependabot cannot update the
images in .github/workflows/tests.yml and tests/container.sh, so a patch update of an image (compose.yaml,
.github/dependabot/mysql/compose.yaml, Dockerfile) has to be made there by hand, and this check fails until it is.
Only the versions have to be the same, not the digests (the same version is rebuilt now and then)."""
import os
import re
import sys

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..')


def read(path):
    with open(os.path.join(ROOT, path), encoding='utf-8') as f:
        return f.read()


def versions(path, image):
    return sorted(set(re.findall(r'\b%s:(\d+\.\d+\.\d+)@sha256:[0-9a-f]{64}' % image, read(path))))


problems = []
for image, paths in [
    ('mariadb', ['compose.yaml', '.github/workflows/tests.yml', 'tests/container.sh']),
    ('mysql', ['.github/dependabot/mysql/compose.yaml', '.github/workflows/tests.yml']),
]:
    found = {path: versions(path, image) for path in paths}
    for path, v in found.items():
        print('%s in %s: %s' % (image, path, ', '.join(v) or 'none'))
        if len(v) != 1:
            problems.append('%s: exactly one version of %s (with digest) expected in %s' % (path, image, path))
    if len({tuple(v) for v in found.values()}) != 1:
        problems.append('the versions of %s differ: %s' % (image, ', '.join('%s %s' % (p, v) for p, v in found.items())))

# the PHP version of the Dockerfile is one of those the tests run with
php = re.search(r'^FROM php:(\d+\.\d+)\.\d+-apache', read('Dockerfile'), re.M)
matrix = re.search(r'php: \[([^\]]*)\]', read('.github/workflows/tests.yml'))
if not php or not matrix:
    problems.append('PHP version of the Dockerfile or the matrix of tests.yml not found')
else:
    tested = re.findall(r"'([\d.]+)'", matrix.group(1))
    print('PHP %s of the Dockerfile, tested with %s' % (php.group(1), ', '.join(tested)))
    if php.group(1) not in tested:
        problems.append('the Dockerfile uses PHP %s, which tests.yml does not test (%s)' % (php.group(1), ', '.join(tested)))

for problem in problems:
    print('::error::' + problem)
sys.exit(1 if problems else 0)
