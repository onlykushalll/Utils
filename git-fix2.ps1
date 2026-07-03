cd 'C:\Users\Default.L-HCG-9FVVGS3\utils-clone'
git add -A 2>&1
Write-Output '=== git status ==='
git status --short 2>&1
Write-Output '=== committing ==='
git commit -m "fix: restore _archive/, add VBS launchers, update .gitignore (logs only), rewrite elaborate README" 2>&1
Write-Output '=== pushing ==='
git push origin HEAD 2>&1
Write-Output '=== git log ==='
git log --oneline -5 2>&1
Write-Output '=== final ~MCPilot~ contents ==='
Get-ChildItem "~MCPilot~" -Force | ForEach-Object { Write-Output "  $($_.Name)" }
Write-Output 'GIT_DONE'