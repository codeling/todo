#!/usr/bin/env python3
"""Writes the database images of the tests as outputs of a workflow step (to $GITHUB_OUTPUT, else to stdout):

  mariadb=mariadb:10.11.19@sha256:...    from compose.yaml
  mysql=mysql:8.4.13@sha256:...          from .github/dependabot/mysql/compose.yaml

These are the files which Dependabot updates (it does not look into workflows), so a pull request of
Dependabot tests the image it proposes. tests/container.sh reads the MariaDB image from compose.yaml too.
It fails when a file has no image pinned by version and digest (or more than one), and when the PHP version
of the Dockerfile is not one of those tests.yml tests."""
import os
import re
import sys

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..')


def read(path):
    with open(os.path.join(ROOT, path), encoding='utf-8') as f:
        return f.read()


problems = []
outputs = []
for image, path in [('mariadb', 'compose.yaml'), ('mysql', '.github/dependabot/mysql/compose.yaml')]:
    found = re.findall(r'^\s*image:\s*(%s:\d+\.\d+\.\d+@sha256:[0-9a-f]{64})\s*$' % image, read(path), re.M)
    if len(found) == 1:
        outputs.append('%s=%s' % (image, found[0]))
    else:
        problems.append('%s: exactly one image "%s:<version>@sha256:<digest>" expected, found %d' % (path, image, len(found)))

# the PHP version of the Dockerfile is one of those the tests run with (in each matrix)
php = re.search(r'^FROM php:(\d+\.\d+)\.\d+-apache', read('Dockerfile'), re.M)
matrices = re.findall(r'php: \[([^\]]*)\]', read('.github/workflows/tests.yml'))
if not php or not matrices:
    problems.append('PHP version of the Dockerfile or a matrix of tests.yml not found')
else:
    for matrix in matrices:
        tested = re.findall(r"'([\d.]+)'", matrix)
        if php.group(1) not in tested:
            problems.append('the Dockerfile uses PHP %s, which a matrix of tests.yml does not test (%s)' % (php.group(1), ', '.join(tested)))

for problem in problems:
    print('::error::' + problem)
if problems:
    sys.exit(1)
target = os.environ.get('GITHUB_OUTPUT')
with open(target, 'a', encoding='utf-8') if target else sys.stdout as out:
    out.write('\n'.join(outputs) + '\n')
