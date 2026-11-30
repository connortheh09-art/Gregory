@echo off
rem Ten normal crafts-only runs for a real failure rate.
cd /d C:\Gregory\Minecraft\exec\deployments\minecraft
set PACKET_DEBUG=1
set CRAFT_ONLY=1
echo [batch] start %DATE% %TIME% > chain_batch.log
for /L %%i in (1,1,10) do (
  echo ===== run %%i ===== >> chain_batch.log
  node probe_chain.js >> chain_batch.log 2>&1
)
echo [batch] done >> chain_batch.log
