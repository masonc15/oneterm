# Called after the phrixus shortcut has chosen a name. Keep the existing Aqua
# login, autossh reconnect and Ctrl+\ behavior, but make closing stash-aware.
oneterm_phrixus() {
  local name=$1 expected=${ONETERM_PHX_ID-} link=${ONETERM_PHX_LINK:-$(/usr/bin/uuidgen)}
  [[ $link =~ '^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$' ]] || return 2
  local cli=$HOME/workspace/oneterm/bin/oneterm
  [[ $name =~ '^[A-Za-z0-9_][A-Za-z0-9._-]{0,39}$' && $name != ls && $name != kill && -n $link ]] || return 2
  local guard= remote
  if [[ -n $expected ]]; then
    [[ $expected =~ '^[0-9]+-[0-9]+$' ]] || return 2
    # Check again at connection time, including every autossh retry. zmx attach
    # by itself would create a blank session or join a replacement by name.
    guard="python3 ~/.oneterm/phrixus.py check $name $expected || exit 1; "
  fi
  remote=": oneterm-phrixus:$link; ${guard}if sudo -n -l /usr/local/sbin/phx-shell >/dev/null 2>&1; then PHX_SESSION=$name exec sudo -n /usr/local/sbin/phx-shell; else echo 'phrixus: keychain shell unavailable; this one will see the keychain locked' >&2; exec zmx attach $name; fi"
  /usr/bin/perl -MPOSIX -e 'POSIX::setsid(); $SIG{$_}=q(IGNORE) for qw(HUP INT TERM); exec @ARGV' \
    "$cli" _phx-watch $$ "$name" "$link" "$expected" </dev/null >/dev/null 2>&1 &!
  local watcher=$!
  AUTOSSH_GATETIME=0 AUTOSSH_POLL=30 autossh -M 0 -q -t \
    -o ControlPath=none -o ServerAliveInterval=10 -o ServerAliveCountMax=3 phrixus "$remote"
  local rc=$?
  kill -KILL $watcher 2>/dev/null
  /bin/rm -f "${ONETERM_HOME:-$HOME/.oneterm}/phrixus/$link"
  if (( rc == 0 )) && ssh phrixus "zmx list --short | grep -Fxq -- '$name' && zmx set '$name' keep=1" 2>/dev/null; then
    print -P "%F{yellow}phrixus: detached, session $name keeps running. Resume: phrixus $name   End: phrixus kill $name%f"
  fi
  return $rc
}
