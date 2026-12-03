/**
 * User-facing first-run texts: security notice (S5, N-SEC-2), sign-in steps,
 * retention choice. Plain strings so the CLI, the host app and the installer
 * can show the same words.
 *
 * @module
 */

/** Text language. */
export type NoticeLocale = "ko" | "en";

/** Picks `ko` for Korean locales, else `en`. */
export function pickLocale(env: Readonly<Record<string, string | undefined>> = process.env): NoticeLocale {
  const hint = env.WWT_LANG ?? env.LC_ALL ?? env.LC_MESSAGES ?? env.LANG ?? Intl.DateTimeFormat().resolvedOptions().locale ?? "";
  return /^ko/i.test(hint) ? "ko" : "en";
}

/** Security notice shown on first run (S5). */
export function securityNotice(locale: NoticeLocale): string[] {
  if (locale === "ko") {
    return [
      "보안 안내 (전용 프로필)",
      "- 이 전용 브라우저의 로그인 정보는 이 PC의 사용자 계정 권한으로 저장됩니다. 일반 Chrome보다 보호가 약합니다(앱 바인딩 암호화를 쓸 수 없음).",
      "- 이 도구로 실행되는 스크립트는 전용 프로필의 로그인 상태로 사이트를 조작할 수 있습니다.",
      "- 프로필 폴더는 현재 Windows/macOS 사용자만 접근하도록 제한합니다. 다른 사용자·다른 PC로 옮기면 로그인이 유지되지 않습니다.",
      "- 비밀번호·쿠키를 대신 복사하지 않습니다. 로그인은 직접 이 창에서 하세요.",
    ];
  }
  return [
    "Security notice (dedicated profile)",
    "- Sign-in data of this dedicated browser is stored with this PC user's permissions. It is protected less than in everyday Chrome (app-bound encryption is not available).",
    "- Scripts run through this tool can act on sites with the signed-in state of the dedicated profile.",
    "- The profile folder is restricted to the current OS user. Moving it to another user or PC will not keep you signed in.",
    "- Passwords and cookies are never copied for you. Sign in yourself in this window.",
  ];
}

/** Retention choice text. */
export function retentionNotice(locale: NoticeLocale, current: "keep" | "deleteOnUninstall"): string[] {
  const now = current === "keep" ? "keep" : "deleteOnUninstall";
  if (locale === "ko") {
    return [
      `전용 프로필 보관 방식(현재: ${now})`,
      "- keep: 프로그램을 제거해도 프로필(로그인 포함)을 남깁니다(기본).",
      "- deleteOnUninstall: 제거할 때 프로필을 함께 지웁니다.",
      "- 바꾸기: btwin profile retention keep|delete   지금 지우기: btwin profile delete <id>",
    ];
  }
  return [
    `Dedicated profile retention (current: ${now})`,
    "- keep: the profile (including sign-ins) stays after uninstall (default).",
    "- deleteOnUninstall: the uninstaller removes the profile.",
    "- Change: btwin profile retention keep|delete   Delete now: btwin profile delete <id>",
  ];
}

/** Sign-in steps shown while the settings window is open. */
export function signinSteps(locale: NoticeLocale, hasSites: boolean): string[] {
  if (locale === "ko") {
    return [
      "열린 전용 Chrome 창에서 Chrome 계정에 로그인하세요(북마크·비밀번호·확장이 동기화됩니다).",
      hasSites ? "그 밖에 쓸 사이트는 같은 창의 탭에 열어 두었습니다. 각각 직접 로그인하세요." : "그 밖에 쓸 사이트에도 이 창에서 직접 로그인하세요.",
      "이 창에는 도구가 아무것도 입력하지 않습니다. 끝나면 계정 저장소가 만들어졌는지 5초마다 확인합니다.",
    ];
  }
  return [
    "In the dedicated Chrome window that just opened, sign in to your Chrome account (bookmarks, passwords and extensions sync).",
    hasSites ? "The other sites you listed are open as tabs of the same window. Sign in to each yourself." : "Sign in yourself, in this window, to any other sites you use.",
    "This tool types nothing into that window. It checks every 5 seconds whether the account storage appeared.",
  ];
}
