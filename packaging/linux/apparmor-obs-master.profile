# OBS MASTER V5.0 — Candidate AppArmor Profile for Ubuntu/Xubuntu 24.04 LTS (Checkpoint 08.5)
# STATUS: CANDIDATE ONLY — DO NOT DEPLOY AUTOMATICALLY ON PRODUCTION (BROADCAST-01).
# Purpose: Enables Electron 45.8.1 unprivileged user-namespace sandboxing cleanly under Ubuntu 24.04's
# kernel.apparmor_restrict_unprivileged_userns=1 policy WITHOUT weakening global kernel settings
# and WITHOUT passing --no-sandbox.
#
# Reference: Ubuntu 24.04 LTS /etc/apparmor.d/ standard Electron userns pattern.
# Manual lab installation (ONLY in authorized disposable Xubuntu 24.04 lab):
#   sudo install -o root -g root -m 0644 packaging/linux/apparmor-obs-master.profile /etc/apparmor.d/obs-master
#   sudo apparmor_parser -r /etc/apparmor.d/obs-master
# Rollback:
#   sudo apparmor_parser -R /etc/apparmor.d/obs-master && sudo rm -f /etc/apparmor.d/obs-master

abi <abi/4.0>,
include <tunables/global>

profile obs-master /opt/obs-master/obs-master flags=(unconfined) {
  userns,

  # Site-specific additions and overrides. See local/README for details.
  include if exists <local/obs-master>
}
