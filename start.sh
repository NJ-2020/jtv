#!/bin/bash
# Start script for Jamali TV with PO token support.
# The bgutil container provides proof-of-origin tokens that bypass
# YouTube's streaming throttle (the 23MB limit).
#
# Usage: ./start.sh
# Stop:  ./stop.sh

set -e

echo "Starting PO token provider (bgutil)..."
if ! sudo docker ps --format '{{.Names}}' | grep -q '^bgutil$'; then
  sudo docker run -d --name bgutil -p 4416:4416 brainicism/bgutil-ytdlp-pot-provider:latest
  echo "Waiting for bgutil to start..."
  sleep 8
else
  echo "bgutil already running."
fi

echo "Checking bgutil health..."
if curl -s --max-time 5 http://127.0.0.1:4416/ping > /dev/null; then
  echo "bgutil OK."
else
  echo "WARNING: bgutil not responding. PO token bypass disabled."
  echo "  Videos will throttle after ~23MB."
fi

echo ""
echo "Starting Jamali TV server..."
node server.js