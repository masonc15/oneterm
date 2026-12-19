# Call from an interactive ssh() function as: oneterm_ssh nuada "$@"
# Only wrap plain logins to the opted-in host and oneterm's own shell restore.
oneterm_ssh() {
    local target=$1 cli=$HOME/workspace/oneterm/bin/oneterm
    shift
    if [[ -o interactive && -t 0 && -t 1 && ${TERM_PROGRAM:-} == ghostty && -x $cli ]] &&
       { [[ $# == 1 && $1 == "$target" ]] ||
         [[ $# == 2 && ( $1 == -t || $1 == -tt ) && $2 == "$target" ]] ||
         [[ $# == 3 && $1 == -t && $2 == "$target" && $3 == "bash -lc '"*'&& exec "$SHELL" -l'"'" ]]; }; then
        "$cli" _ssh "$(/usr/bin/uuidgen)" "$@"
    else
        command ssh "$@"
    fi
}
