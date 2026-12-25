#!/usr/bin/env sh
# Starts the agent and restarts it if the connection drops. Exit code 77 = another agent is already running.
cd "$(dirname "$0")/agent" || exit 1
while true; do
  node agent.js
  [ $? -eq 77 ] && exit 0
  echo "Agent stopped, restarting in 5 s..."
  sleep 5
done
