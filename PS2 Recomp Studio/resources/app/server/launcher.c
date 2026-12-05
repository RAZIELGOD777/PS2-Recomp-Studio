/* PS2 Recomp Studio game launcher: "<Game>.exe" starts the recompiled game with the settings in "<Game>.args" next to it.
   The .args file is UTF-8 text, one item per line:
     exe <path of ps2run.exe>      (relative paths are from this folder)
     dir <working folder>          (optional)
     env NAME=value               (optional, repeatable)
     arg <one argument>            (repeatable, in order)
   Lines starting with # are notes. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

static wchar_t *widen(const char *s) {
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    wchar_t *w = (wchar_t *)calloc((size_t)n + 1, sizeof(wchar_t));
    MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
    return w;
}

/* appends one argument quoted the way CommandLineToArgvW reads it back */
static void append_arg(wchar_t *cmd, size_t cap, const wchar_t *a) {
    size_t len = wcslen(cmd);
    if (len) cmd[len++] = L' ';
    int quote = (*a == 0) || wcspbrk(a, L" \t\"") != NULL;
    if (quote) cmd[len++] = L'"';
    for (const wchar_t *p = a; *p && len + 4 < cap; p++) {
        size_t bs = 0;
        while (*p == L'\\') { bs++; p++; }
        if (*p == 0) { for (size_t i = 0; i < (quote ? bs * 2 : bs); i++) cmd[len++] = L'\\'; break; }
        if (*p == L'"') { for (size_t i = 0; i < bs * 2 + 1; i++) cmd[len++] = L'\\'; cmd[len++] = L'"'; }
        else { for (size_t i = 0; i < bs; i++) cmd[len++] = L'\\'; cmd[len++] = *p; }
    }
    if (quote) cmd[len++] = L'"';
    cmd[len] = 0;
}

static void fail(const wchar_t *msg) { MessageBoxW(NULL, msg, L"PS2 Recomp Studio", MB_ICONERROR); }

int WINAPI wWinMain(HINSTANCE inst, HINSTANCE prev, PWSTR line, int show) {
    (void)inst; (void)prev; (void)line; (void)show;
    wchar_t self[MAX_PATH * 4];
    GetModuleFileNameW(NULL, self, MAX_PATH * 4);
    wchar_t folder[MAX_PATH * 4];
    wcscpy(folder, self);
    wchar_t *slash = wcsrchr(folder, L'\\');
    if (slash) slash[1] = 0;
    wchar_t argsPath[MAX_PATH * 4];
    wcscpy(argsPath, self);
    wchar_t *dot = wcsrchr(argsPath, L'.');
    if (dot) wcscpy(dot, L".args"); else wcscat(argsPath, L".args");

    FILE *f = _wfopen(argsPath, L"rb");
    if (!f) { fail(L"The .args file that belongs to this program is missing. Make the game again in PS2 Recomp Studio (Export)."); return 1; }

    static wchar_t cmd[32768];
    wchar_t exe[MAX_PATH * 4] = L"", dir[MAX_PATH * 4] = L"";
    char buf[8192];
    cmd[0] = 0;
    while (fgets(buf, sizeof buf, f)) {
        size_t n = strlen(buf);
        while (n && (buf[n - 1] == '\n' || buf[n - 1] == '\r')) buf[--n] = 0;
        if (n >= 3 && (unsigned char)buf[0] == 0xEF && (unsigned char)buf[1] == 0xBB && (unsigned char)buf[2] == 0xBF) memmove(buf, buf + 3, n - 2);
        if (!buf[0] || buf[0] == '#') continue;
        wchar_t *w = widen(buf + 4);
        if (!strncmp(buf, "exe ", 4)) {
            if (w[0] && w[1] == L':') wcscpy(exe, w); else { wcscpy(exe, folder); wcscat(exe, w); }
        } else if (!strncmp(buf, "dir ", 4)) {
            if (w[0] && w[1] == L':') wcscpy(dir, w); else { wcscpy(dir, folder); wcscat(dir, w); }
        } else if (!strncmp(buf, "env ", 4)) {
            wchar_t *eq = wcschr(w, L'=');
            if (eq) { *eq = 0; SetEnvironmentVariableW(w, eq + 1); }
        } else if (!strncmp(buf, "arg ", 4)) {
            append_arg(cmd, 32768, w);
        }
        free(w);
    }
    fclose(f);
    if (!exe[0]) { fail(L"The .args file names no program."); return 1; }

    static wchar_t full[32768 + MAX_PATH * 4];
    full[0] = 0;
    append_arg(full, 32768 + MAX_PATH * 4, exe);
    if (cmd[0]) { wcscat(full, L" "); wcscat(full, cmd); }

    STARTUPINFOW si; PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof si); si.cb = sizeof si;
    memset(&pi, 0, sizeof pi);
    if (!dir[0]) { wcscpy(dir, exe); wchar_t *s2 = wcsrchr(dir, L'\\'); if (s2) *s2 = 0; }
    if (!CreateProcessW(exe, full, NULL, NULL, FALSE, 0, NULL, dir, &si, &pi)) {
        wchar_t msg[MAX_PATH * 5];
        swprintf(msg, MAX_PATH * 5, L"Could not start the game:\n%ls\n\nIs the disc image still where it was when the game was made? Make it again in PS2 Recomp Studio if it moved.", exe);
        fail(msg);
        return 1;
    }
    CloseHandle(pi.hThread);
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD code = 0;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hProcess);
    return (int)code;
}
