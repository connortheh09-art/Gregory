@echo off
rem Qualification run launcher: fixed directory, debug packets on, commit recorded in the log.
cd /d C:\Gregory\Minecraft\exec\deployments\minecraft
set PACKET_DEBUG=1
echo [run] commit 6a12aff start %DATE% %TIME% > chain_v7.log
node probe_chain.js >> chain_v7.log 2>&1
echo [run] exit=%ERRORLEVEL% >> chain_v7.log
type chain_v7.log
