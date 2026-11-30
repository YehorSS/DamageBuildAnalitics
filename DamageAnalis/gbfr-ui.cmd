@echo off
title GBFR Build Analyzer
node "%~dp0gbfr.mjs" ui %*
if errorlevel 1 pause
