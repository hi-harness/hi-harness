import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useLocale } from '../../i18n/locale';
import policies from '../../i18n/mobile-privacy.json';
import { useTheme } from '../../theme/theme';
import { AppBottomSheet, Button } from '../../ui';

export function PrivacyPolicy() {
  const { language } = useLocale();
  const { theme } = useTheme();
  const [visible, setVisible] = useState(false);
  const policy = policies[language];
  const body = [styles.body, { color: theme.colors.ink }];

  return (
    <>
      <Button
        label={policy.title}
        variant="ghost"
        size="pill-sm"
        onPress={() => setVisible(true)}
      />
      <AppBottomSheet visible={visible} title={policy.title} onClose={() => setVisible(false)}>
        <Text style={body}>{policy.intro}</Text>
        {Object.entries(policy.sections).map(([key, section]) => (
          <View key={key} style={styles.section}>
            <Text
              accessibilityRole="header"
              style={[styles.heading, { color: theme.colors.inkStrong }]}
            >
              {section.title}
            </Text>
            <Text selectable style={body}>
              {section.body}
            </Text>
          </View>
        ))}
      </AppBottomSheet>
    </>
  );
}

const styles = StyleSheet.create({
  section: { marginTop: 18, gap: 5 },
  heading: { fontSize: 16, fontWeight: '600' },
  body: { fontSize: 15, lineHeight: 22 },
});
