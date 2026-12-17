# The JDK the members of a mock cluster run (sourced; bash 3.2).
#
# start-cluster.sh resolves OAK_JAVA_HOME once (as given, else the java on PATH), records it in the
# launch record, and debug/run-validator-node.sh runs $OAK_JAVA_HOME/bin/java. A member restarted
# later (member.sh, the mock console) therefore runs the JDK its peers run, whatever java is on the
# PATH of the shell that restarts it. Without OAK_JAVA_HOME the java on PATH runs, as before.

# oak_java_bin: the java to run.
oak_java_bin() {
  if [ -n "${OAK_JAVA_HOME:-}" ]; then
    echo "$OAK_JAVA_HOME/bin/java"
  else
    echo java
  fi
}

# oak_java_resolve_home: the java.home of oak_java_bin, or nothing when it cannot tell.
oak_java_resolve_home() {
  "$(oak_java_bin)" -XshowSettings:properties -version 2>&1 \
    | awk -F' = ' '/^ *java\.home = / { print $2; exit }'
}

# oak_java_version HOME: JAVA_VERSION from HOME/release, else "unknown".
oak_java_version() {
  local line
  line="$(grep -m1 '^JAVA_VERSION=' "$1/release" 2>/dev/null || true)"
  line="${line#JAVA_VERSION=}"
  line="${line//\"/}"
  echo "${line:-unknown}"
}
