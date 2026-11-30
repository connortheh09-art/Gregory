@echo off
rem Deliberate stress run: no 250 ms wait, our own put-away forced, so the fallback is proven or
rem disproven in one run instead of waiting for a timing failure to show up by chance.
cd /d C:\Gregory\Minecraft\exec\deployments\minecraft
set PACKET_DEBUG=1
set CRAFT_ONLY=1
set FORCE_PUTAWAY=1
echo [run] craft_only FORCE_PUTAWAY start %DATE% %TIME% > chain_force.log
echo [run] probe_chain.js sha256: >> chain_force.log
certutil -hashfile probe_chain.js SHA256 | findstr /v CertUtil >> chain_force.log
node probe_chain.js >> chain_force.log 2>&1
echo [run] exit=%ERRORLEVEL% >> chain_force.log
