@echo off
REM Windows wrapper for scripts/ias (bash script)
REM Requires Git for Windows to be installed

setlocal EnableExtensions

call :find_git_bash
if not defined BASH_EXE (
    echo Error: Git Bash not found. Please install Git for Windows.
    echo Download from: https://git-scm.com/download/win
    exit /b 1
)

"%BASH_EXE%" "%~dp0ias" %*
exit /b %errorlevel%

:find_git_bash
for %%B in (
    "%ProgramFiles%\Git\bin\bash.exe"
    "%ProgramFiles%\Git\usr\bin\bash.exe"
    "%ProgramFiles(x86)%\Git\bin\bash.exe"
    "%ProgramFiles(x86)%\Git\usr\bin\bash.exe"
    "%LOCALAPPDATA%\Programs\Git\bin\bash.exe"
    "%LOCALAPPDATA%\Programs\Git\usr\bin\bash.exe"
) do (
    if not defined BASH_EXE if exist "%%~B" set "BASH_EXE=%%~B"
)
if defined BASH_EXE exit /b 0

for /f "delims=" %%B in ('where bash 2^>nul') do (
    echo(%%B | findstr /I "\\Microsoft\\WindowsApps\\bash.exe" >nul
    if errorlevel 1 (
        echo(%%B | findstr /I "\\Windows\\System32\\bash.exe" >nul
        if errorlevel 1 (
            set "BASH_EXE=%%B"
            exit /b 0
        )
    )
)
exit /b 0
