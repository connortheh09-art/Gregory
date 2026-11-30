@echo off
rem Craft-only qualification: log supplied by /give, so the chop bug cannot block the receipt.
cd /d C:\Gregory\Minecraft\exec\deployments\minecraft
set PACKET_DEBUG=1
set CRAFT_ONLY=1
echo [run] craft_only log_via_give start %DATE% %TIME% > chain_craft.log
echo [run] probe_chain.js sha256: >> chain_craft.log
certutil -hashfile probe_chain.js SHA256 | findstr /v CertUtil >> chain_craft.log
node probe_chain.js >> chain_craft.log 2>&1
echo [run] exit=%ERRORLEVEL% >> chain_craft.log
