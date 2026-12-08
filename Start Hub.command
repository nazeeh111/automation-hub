#!/bin/bash
set -e
if ! /bin/bash "$(dirname "$0")/mac/hub" open; then
  printf '\nSee mac/README.md for setup and troubleshooting.\n'
  if [[ -t 0 ]]; then
    read -r -p 'Press Return to close. '
  fi
  exit 1
fi
