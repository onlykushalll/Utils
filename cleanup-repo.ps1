cd 'C:\Users\Default.L-HCG-9FVVGS3\utils-clone'

Write-Output '=== Removing logs/ from git tracking ==='
git rm -r --cached "~MCPilot~/logs" 2>&1
Write-Output '=== Removing _archive/ from git tracking ==='
git rm -r --cached "~MCPilot~/_archive" 2>&1

Write-Output '=== git add -A ==='
git add -A 2>&1

Write-Output '=== git status ==='
git status --short 2>&1

Write-Output '=== committing ==='
git commit -m "chore: add .gitignore; remove logs/ and _archive/ from tracking" 2>&1

Write-Output '=== pushing ==='
git push origin HEAD 2>&1

Write-Output '=== git log ==='
git log --oneline -5 2>&1

Write-Output '=== final ~MCPilot~ contents in repo ==='
Get-ChildItem -Path "~MCPilot~" -Force | ForEach-Object { Write-Output "  $($_.Name)" }
Write-Output 'CLEANUP_DONE'