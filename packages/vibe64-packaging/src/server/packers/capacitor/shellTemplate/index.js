// The pinned Android shell Vibe64 generates for a `capacitor` package. Every
// version Vibe64 pins for the APK lives here, so a template change is one
// reviewed edit and shows up in the plan's template record. The shell pins its
// direct npm packages exactly but has no lockfile: `npm install` resolves their
// own dependencies (those of @capacitor/cli and of the plugins) from the
// registry on the day of the build, so a later build of the same saved commit
// can differ where one of those changed.
//
// Capacitor 9.0.0's own Android template supplies AGP 9.4.1 and Gradle 9.8.2, and
// its app/build.gradle names no targetSdkVersion, so AGP targets compileSdk: the
// two levels are one. Vibe64 pins the SDK levels, the Gradle distribution
// checksum, the SDK platform and the build-tools AGP 9.4 needs (36.0.0, its
// minimum and default), and patches the generated project (shellPatch.js). The
// Capacitor 9 CLI needs Node.js 24 or newer; it runs on the editor's own Node.js.
const CAPACITOR_SHELL_TEMPLATE = Object.freeze({
  id: "vibe64.capacitor-android.v2",
  capacitor: "9.0.0",
  compileSdk: 37,
  targetSdk: 37,
  minSdk: 26,
  buildTools: "36.0.0",
  // Google's SDK repository names API 37's platform package with its minor level.
  platform: "android-37.0",
  java: 21,
  node: 24,
  gradle: Object.freeze({
    version: "9.8.2",
    distributionUrl: "https\\://services.gradle.org/distributions/gradle-9.8.2-all.zip",
    distributionSha256Sum: "a1bb7e9651ef09e4cd9a62d471564e0ee23b5757e5f21fd7358d7cfc21018fdf"
  }),
  // AndroidX levels Capacitor 9.0.0 was released against (its variables.gradle).
  androidx: Object.freeze({
    androidxActivityVersion: "1.13.0",
    androidxAppCompatVersion: "1.8.0",
    androidxCoordinatorLayoutVersion: "1.3.0",
    androidxCoreVersion: "1.19.1",
    androidxFragmentVersion: "1.9.1",
    coreSplashScreenVersion: "1.2.0",
    androidxWebkitVersion: "1.17.1",
    junitVersion: "4.13.2",
    androidxJunitVersion: "1.3.0",
    androidxEspressoCoreVersion: "3.7.0",
    cordovaAndroidVersion: "15.1.0"
  })
});

// The shell's own npm packages, always at the pinned Capacitor version.
const SHELL_RUNTIME_PACKAGES = Object.freeze(["@capacitor/android", "@capacitor/core"]);
const SHELL_TOOL_PACKAGES = Object.freeze(["@capacitor/cli"]);

function shellTemplateRecord() {
  return {
    "capacitor-android-shell": CAPACITOR_SHELL_TEMPLATE.id,
    capacitor: CAPACITOR_SHELL_TEMPLATE.capacitor,
    "android-target-sdk": String(CAPACITOR_SHELL_TEMPLATE.targetSdk),
    "android-build-tools": CAPACITOR_SHELL_TEMPLATE.buildTools,
    gradle: CAPACITOR_SHELL_TEMPLATE.gradle.version
  };
}

export { CAPACITOR_SHELL_TEMPLATE, SHELL_RUNTIME_PACKAGES, SHELL_TOOL_PACKAGES, shellTemplateRecord };
