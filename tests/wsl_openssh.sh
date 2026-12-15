#!/bin/sh
# Linux OpenSSH for the Windows e2e (tests/test_tauri_windows.py), in a throwaway WSL 1
# distribution on the CI runner. Run as root: sh wsl_openssh.sh [prefix] [user] [uid]
#
# The openssh packages' install scripts create the sshd system user, which needs the
# /etc/passwd lock that WSL 1 cannot take ("Failed to take /etc/passwd lock: Invalid argument").
# So the packages are only unpacked (dpkg -x) into a folder, and sshd runs unprivileged as one
# test user with the test's own config and host key, as the Linux tests run it: no privilege
# separation user is needed then. The libraries they link against are installed normally
# (their install scripts only run ldconfig).
set -eu
prefix=${1:-/opt/hopline-openssh}
user=${2:-hopline}
uid=${3:-4242}

if [ ! -x "$prefix/usr/sbin/sshd" ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  work=$(mktemp -d)
  cd "$work"
  apt-get download openssh-server openssh-sftp-server openssh-client
  libraries=$(apt-cache depends --no-recommends --no-suggests --no-conflicts --no-breaks --no-replaces \
      --no-enhances openssh-server openssh-sftp-server openssh-client |
    awk '$1 ~ /Depends:$/ && $2 ~ /^(lib|zlib)/ { print $2 }' | sort -u)
  # shellcheck disable=SC2086
  apt-get install -y -q --no-install-recommends $libraries
  mkdir -p "$prefix"
  for package in ./*.deb; do dpkg -x "$package" "$prefix"; done
  cd /
  rm -rf "$work"
fi

for program in usr/sbin/sshd usr/bin/ssh-keygen usr/bin/ssh usr/lib/openssh/sftp-server; do
  if ldd "$prefix/$program" | grep -q "not found"; then
    echo "$program is missing libraries:" >&2
    ldd "$prefix/$program" | grep "not found" >&2
    exit 1
  fi
done

# useradd also needs the /etc/passwd lock, so the test user's entries are written directly.
if ! grep -q "^$user:" /etc/passwd; then
  echo "$user:x:$uid:$uid:Hopline e2e:/home/$user:/bin/bash" >> /etc/passwd
  echo "$user:x:$uid:" >> /etc/group
fi
mkdir -p "/home/$user"
chown "$uid:$uid" "/home/$user"

# Make the test user the default WSL user and disable any first-run OOBE prompt so
# interactive `wsl.exe -d <distro> --cd ~` opens bash instead of asking to create a user.
if [ ! -f /etc/wsl.conf ]; then
  printf '[user]\ndefault=%s\n' "$user" > /etc/wsl.conf
elif ! grep -q "^[[:space:]]*default[[:space:]]*=[[:space:]]*$user[[:space:]]*\$" /etc/wsl.conf; then
  printf '\n[user]\ndefault=%s\n' "$user" >> /etc/wsl.conf
fi
if [ -f /etc/wsl-distribution.conf ]; then
  sed -i -e "s/^[[:space:]]*command[[:space:]]*=.*/command = \/bin\/true/" \
         -e "s/^[[:space:]]*defaultUid[[:space:]]*=.*/defaultUid = $uid/" \
         /etc/wsl-distribution.conf
fi
"$prefix/usr/bin/ssh" -V 2>&1
