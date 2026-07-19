#!/bin/bash
# Stop script for Jamali TV and bgutil.
pkill -f "node server.js" 2>/dev/null || true
sudo docker stop bgutil 2>/dev/null || true
echo "Stopped."