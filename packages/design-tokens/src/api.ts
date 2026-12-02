export interface DesignTokens {
  colors: Readonly<Record<string, string>>;
  spacing: Readonly<Record<string, number>>;
  typography: Readonly<
    Record<string, { fontFamily: string; fontSize: number; lineHeight: number }>
  >;
}
