#!/bin/sh
# Sourceable S-2 shell wrapper for `swarm state-context`.
# Assigns only the fixed SWARM_CTX_* scalar allowlist and never uses eval.

swarm_state_context_load() {
  _sc_output=$(swarm state-context --shell "$@") || return 1
  [ -n "$_sc_output" ] || return 1
  _sc_schema=0
  while IFS= read -r _sc_line; do
    [ -n "$_sc_line" ] || continue
    _sc_name=${_sc_line%%=*}
    _sc_value=${_sc_line#*=}
    case "$_sc_value" in
      "'"*"'") ;;
      *) return 1 ;;
    esac
    _sc_value=${_sc_value#"'"}
    _sc_value=${_sc_value%"'"}
    case "$_sc_value" in
      *"'"*) return 1 ;;
    esac
    case "$_sc_name" in
      SWARM_CTX_SCHEMA)
        [ "$_sc_value" = 1 ] || return 1
        _sc_schema=1
        SWARM_CTX_SCHEMA=$_sc_value ;;
      SWARM_CTX_LAYOUT)
        case "$_sc_value" in canonical|legacy|ambiguous) ;; *) return 1 ;; esac
        SWARM_CTX_LAYOUT=$_sc_value ;;
      SWARM_CTX_GENERATION)
        case "$_sc_value" in 1|2|none) ;; *) return 1 ;; esac
        SWARM_CTX_GENERATION=$_sc_value ;;
      SWARM_CTX_SOURCE)
        case "$_sc_value" in cli|unit-env|unit-env-alias|env|env-alias|default|detected-marker|ambiguous) ;; *) return 1 ;; esac
        SWARM_CTX_SOURCE=$_sc_value ;;
      SWARM_CTX_ALIAS_USED)
        case "$_sc_value" in 0|1) ;; *) return 1 ;; esac
        SWARM_CTX_ALIAS_USED=$_sc_value ;;
      SWARM_CTX_SYSTEMD)
        case "$_sc_value" in 0|1) ;; *) return 1 ;; esac
        SWARM_CTX_SYSTEMD=$_sc_value ;;
      SWARM_CTX_AUTHORITY)
        case "$_sc_value" in none|candidate|identified|verified) ;; *) return 1 ;; esac
        SWARM_CTX_AUTHORITY=$_sc_value ;;
      SWARM_CTX_CAN_PROCEED)
        case "$_sc_value" in 0|1) ;; *) return 1 ;; esac
        SWARM_CTX_CAN_PROCEED=$_sc_value ;;
      SWARM_CTX_REQUIRED_ACTION)
        if [ -n "$_sc_value" ]; then
          case "$_sc_value" in *[!a-z0-9-]*) return 1 ;; esac
        fi
        SWARM_CTX_REQUIRED_ACTION=$_sc_value ;;
      SWARM_CTX_DIAGNOSTIC_CODES)
        if [ -n "$_sc_value" ]; then
          case "$_sc_value" in *[!a-z0-9_,]*) return 1 ;; esac
        fi
        SWARM_CTX_DIAGNOSTIC_CODES=$_sc_value ;;
      *) return 1 ;;
    esac
  done <<SC_EOF
$_sc_output
SC_EOF
  [ "$_sc_schema" = 1 ]
}

# Print one context field (validated by the authoritative resolver).
swarm_state_context_get() {
  [ "$#" -eq 1 ] || return 2
  swarm state-context --print "$1"
}

# Print the full JSON context.
swarm_state_context_json() {
  swarm state-context --json "$@"
}
