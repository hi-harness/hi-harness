import { useEffect, useState, type ReactNode } from 'react';
import { Keyboard, KeyboardAvoidingView, Platform, StyleSheet, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets, type Edge } from 'react-native-safe-area-context';
import { useTheme } from '../theme/theme';

/**
 * Canonical mobile screen container unifying safe-area edges and platform keyboard avoidance.
 *
 * - iOS uses native KeyboardAvoidingView with `padding` behavior.
 * - Android (API 35/36 edge-to-edge where `windowSoftInputMode="adjustResize"` does not resize
 *   the window reliably) listens to real IME height. Because React Native's `keyboardDidShow`
 *   height excludes the bottom system navigation bar inset (`overrideNonDecorFrame`), keeping
 *   the bottom safe-area inset (or adding `insets.bottom` when the caller omits the `bottom`
 *   edge) lifts the content to the exact top edge of the IME with zero clipping and zero
 *   leftover gap on dismiss.
 */
export function Screen({
  children,
  edges = ['top', 'bottom'],
  keyboardAvoiding = false,
  header,
}: {
  children: ReactNode;
  edges?: readonly Edge[];
  keyboardAvoiding?: boolean;
  header?: ReactNode;
}) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const [androidImeHeight, setAndroidImeHeight] = useState(0);

  useEffect(() => {
    if (!keyboardAvoiding || Platform.OS !== 'android') return;
    const current = Keyboard.metrics?.();
    if (current && current.height > 0) {
      setAndroidImeHeight(current.height);
    }
    const showSub = Keyboard.addListener('keyboardDidShow', (event) => {
      setAndroidImeHeight(Math.max(0, event.endCoordinates.height));
    });
    const hideSub = Keyboard.addListener('keyboardDidHide', () => {
      setAndroidImeHeight(0);
    });
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, [keyboardAvoiding]);

  const androidImePadding =
    keyboardAvoiding && Platform.OS === 'android' && androidImeHeight > 0
      ? androidImeHeight + (edges.includes('bottom') ? 0 : insets.bottom)
      : 0;

  return (
    <SafeAreaView
      edges={edges as Edge[]}
      style={[styles.root, { backgroundColor: theme.colors.canvas }]}
    >
      {header}
      {keyboardAvoiding ? (
        Platform.OS === 'ios' ? (
          <KeyboardAvoidingView style={styles.flex} behavior="padding" keyboardVerticalOffset={0}>
            {children}
          </KeyboardAvoidingView>
        ) : (
          <View
            style={[styles.flex, androidImePadding > 0 && { paddingBottom: androidImePadding }]}
          >
            {children}
          </View>
        )
      ) : (
        <View style={styles.flex}>{children}</View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  flex: {
    flex: 1,
  },
});
