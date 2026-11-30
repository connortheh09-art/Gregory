@echo off
rem Qualification run launcher: fixed directory, debug packets on, code identity recorded in the log.
cd /d C:\Gregory\Minecraft\exec\deployments\minecraft
set PACKET_DEBUG=1
echo [run] start %DATE% %TIME% > chain_v7.log
echo [run] probe_chain.js sha256: >> chain_v7.log
certutil -hashfile probe_chain.js SHA256 | findstr /v CertUtil >> chain_v7.log
node probe_chain.js >> chain_v7.log 2>&1
echo [run] exit=%ERRORLEVEL% >> chain_v7.log
type chain_v7.log
