# Storybook, from features/codegen-and-checks.md: one story in the dark theme. Run: verify.sh drive codegen-and-checks
open_storybook("templates-connections-page--healthy", theme="dark")
until("document.documentElement.classList.contains('dark')", True, 30)
until("document.querySelector('#storybook-root h1')?.textContent", "Connections", 30)
shot("storybook-connections-healthy-dark")
print("storybook: PASS")
