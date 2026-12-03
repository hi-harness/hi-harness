# UI components and styles

- Prefer HeroUI components for shared UI patterns and HeroUI theme tokens and variants for shared styles. Use custom components or CSS when the library does not cover the required behavior.
- Use HeroUI Toast for in-app notifications. Use the `danger` variant for errors and exceptions and the `default` variant for guidance and routine feedback.
- When a missing assistant, runtime, model configuration, or required permission blocks an action, show a persistent `danger` toast with a dismiss control. Keep it visible while the condition persists until the user dismisses it.
