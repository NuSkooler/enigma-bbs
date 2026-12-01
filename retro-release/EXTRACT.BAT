@echo off
rem
rem  Unpacks ENiGMA BBS @VERSION@ from ENIGMA.ZIP, next to this script.
rem
rem      EXTRACT.BAT [DIR]
rem
rem  DIR (the current directory if not given) gets enigma-bbs-@VERSION@\. An
rem  existing enigma-bbs-@VERSION@\ is never overwritten. Nothing else is run:
rem  no npm, no install. The next steps are printed at the end.
rem
setlocal

set "TOP=enigma-bbs-@VERSION@"
set "ZIP=%~dp0ENIGMA.ZIP"
if not exist "%ZIP%" goto nozip

rem  tar.exe (bsdtar) comes with Windows 10 1803 and later; the full path
rem  passes over another tar (Git's, say) that cannot read a ZIP.
set "TOOL="
if exist "%SystemRoot%\System32\tar.exe" set "TOOL=tar"
if defined TOOL goto havetool
where powershell >nul 2>nul
if not errorlevel 1 set "TOOL=ps"
if not defined TOOL goto notool
:havetool

set "DEST=%~1"
if "%DEST%"=="" set "DEST=."
if not exist "%DEST%\" mkdir "%DEST%"
if not exist "%DEST%\" goto nodest
for %%I in ("%DEST%") do set "DEST=%%~fI"

set "TARGET=%DEST%\%TOP%"
if exist "%TARGET%" goto exists

if "%TOOL%"=="ps" goto useps

:usetar
rem  From inside DEST, not with -C: a DEST ending in a backslash (D:\)
rem  would turn -C "D:\" into an escaped quote.
pushd "%DEST%"
"%SystemRoot%\System32\tar.exe" -xf "%ZIP%"
set "RC=%ERRORLEVEL%"
popd
if not "%RC%"=="0" goto failed
goto done

:useps
powershell -NoProfile -Command "Expand-Archive -LiteralPath $env:ZIP -DestinationPath $env:DEST"
if errorlevel 1 goto failed
goto done

:done
if not exist "%TARGET%\main.js" goto failed
echo.
echo ENiGMA BBS @VERSION@ is unpacked in %TARGET%
echo.
echo Next steps:
echo.
echo   1. Install Node.js @NODE@, with Python 3 and the Visual Studio C++ build
echo      tools ("Desktop development with C++") for the native modules.
echo   2. cd /d "%TARGET%"
echo   3. npm ci
echo   4. node oputil.js config new
echo   5. node main.js
echo   6. From another window: telnet localhost 8888
echo.
echo See ENIGMA.DOC, "Initial Configuration".
endlocal
exit /b 0

:nozip
echo EXTRACT.BAT: ENIGMA.ZIP is not next to this script, in %~dp0 1>&2
exit /b 1

:nodest
echo EXTRACT.BAT: cannot create %DEST% 1>&2
exit /b 1

:exists
echo EXTRACT.BAT: %TARGET% already exists. 1>&2
echo Move it out of the way, or give another directory: EXTRACT.BAT DIR 1>&2
exit /b 1

:notool
echo EXTRACT.BAT: found neither tar.exe (Windows 10 1803 and later) nor PowerShell 1>&2
echo to unpack ENIGMA.ZIP. 1>&2
echo Unpack ENIGMA.ZIP with any unzip tool instead. 1>&2
exit /b 1

:failed
echo EXTRACT.BAT: unpacking %ZIP% did not make %TARGET% 1>&2
exit /b 1
