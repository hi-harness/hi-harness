import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Clipboard from 'expo-clipboard';
import * as ImagePicker from 'expo-image-picker';
import { detectQrFromImageUri } from '../../transport/hub-crypto';
import {
  isPairingLink,
  parseMobilePairingUri,
  type HubPairingInvite,
} from '@hi-harness/secure-transport/client';
import type { ParsedPairingTicket } from '@hi-harness/client-sdk';
import { useTheme } from '../../theme/theme';
import { useLocale } from '../../i18n/locale';
import { useConnection } from '../../session/connection-manager';
import {
  AppBar,
  AppBottomSheet,
  Button,
  HaiAvatar,
  IconButton,
  ListRow,
  MobileIcon,
  SectionHeader,
  StatusLabel,
  TextField,
} from '../../ui';
import type { SavedRuntimeProfile } from '../../storage/profiles';

type ConnectStep = 'welcome' | 'scan' | 'manual';

export function ConnectionFlowScreen({
  onOpenWorkbench,
  initialMode,
  reloginProfile,
  onCancelAdding,
}: {
  onOpenWorkbench?: (() => void) | undefined;
  initialMode?: ConnectStep | undefined;
  reloginProfile?: SavedRuntimeProfile | null | undefined;
  onCancelAdding?: (() => void) | undefined;
}) {
  const { theme } = useTheme();
  const { t } = useLocale();
  const {
    phase,
    activeProfile,
    profiles,
    connectingHostLabel,
    failure,
    pairWithUri,
    loginManually,
    switchProfile,
    retryLastConnection,
    cancelConnecting,
    enterOfflineMode,
  } = useConnection();

  const [step, setStep] = useState<ConnectStep>(
    initialMode ?? (reloginProfile && !('hostId' in reloginProfile) ? 'manual' : 'welcome'),
  );
  const [pasteSheetOpen, setPasteSheetOpen] = useState(false);
  const [pasteValue, setPasteValue] = useState('');
  const [reconnectSheetOpen, setReconnectSheetOpen] = useState(false);

  const candidate = reloginProfile ?? (phase === 'expired' ? activeProfile : null);
  const targetRelogin = candidate && 'hostId' in candidate ? null : candidate;
  const [runtimeUrl, setRuntimeUrl] = useState(targetRelogin?.endpoint ?? '');
  const [account, setAccount] = useState(targetRelogin?.accountEmail ?? '');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const scanLockedRef = useRef(false);

  useEffect(() => {
    if (targetRelogin) {
      setRuntimeUrl((prev) => prev || targetRelogin.endpoint);
      setAccount((prev) => prev || targetRelogin.accountEmail);
    }
  }, [targetRelogin]);

  const parsedPaste = useMemo<{
    ticket?: ParsedPairingTicket | HubPairingInvite;
    error?: string;
  }>(() => {
    const trimmed = pasteValue.trim();
    if (!trimmed) return {};
    try {
      return { ticket: parseMobilePairingUri(trimmed) };
    } catch {
      return { error: t('connect.pasteInvalid') };
    }
  }, [pasteValue, t]);

  const handleSubmitManual = async () => {
    const trimmedUrl = runtimeUrl.trim();
    const trimmedAccount = account.trim();
    if (!trimmedUrl || !trimmedAccount || !password) return;
    if (!/^https:\/\//i.test(trimmedUrl)) {
      setFormError(t('connect.httpsRequired'));
      return;
    }
    setFormError(null);
    const matchingExisting =
      targetRelogin &&
      targetRelogin.endpoint.replace(/\/+$/, '').toLowerCase() ===
        trimmedUrl.replace(/\/+$/, '').toLowerCase()
        ? targetRelogin
        : undefined;
    await loginManually({
      baseUrl: trimmedUrl,
      username: trimmedAccount,
      password,
      existingProfile: matchingExisting,
    });
    setPassword('');
  };

  const handleSubmitPaste = async () => {
    const trimmed = pasteValue.trim();
    if (!trimmed || !parsedPaste.ticket) return;
    setPasteSheetOpen(false);
    setPasteValue('');
    if (await pairWithUri(trimmed)) onCancelAdding?.();
  };

  const pairScannedCode = async (data: string) => {
    const uri = data.trim();
    if (!isPairingLink(uri)) return false;
    setStep('welcome');
    if (await pairWithUri(uri)) onCancelAdding?.();
    return true;
  };

  const handleBarcodeScanned = ({ data }: { data: string }) => {
    if (scanLockedRef.current) return;
    scanLockedRef.current = true;
    void pairScannedCode(data).finally(() => {
      scanLockedRef.current = false;
    });
  };

  const scanFromPhoto = async () => {
    if (scanLockedRef.current) return;
    scanLockedRef.current = true;
    try {
      const photo = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 1,
      });
      if (photo.canceled) return;
      const uri = photo.assets[0]?.uri;
      const data = uri && (await detectQrFromImageUri(uri));
      if (!data || !(await pairScannedCode(data))) Alert.alert(t('connect.noPairingQr'));
    } catch {
      Alert.alert(t('connect.photoError'));
    } finally {
      scanLockedRef.current = false;
    }
  };

  const pasteFromClipboard = async () => {
    try {
      const value = (await Clipboard.getStringAsync()).trim();
      if (value) setPasteValue(value);
      else Alert.alert(t('connect.clipboardEmpty'));
    } catch {
      Alert.alert(t('connect.clipboardError'));
    }
  };

  // Screen 109 · Connecting
  if (phase === 'connecting' || phase === 'booting') {
    return (
      <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.canvas }]}>
        <View style={styles.centeredState}>
          <ActivityIndicator size="small" color={theme.colors.ink} />
          <Text style={[styles.stateTitle, { color: theme.colors.inkStrong, marginTop: 18 }]}>
            {t('connect.connectingTitle')}
          </Text>
          {connectingHostLabel ? (
            <Text style={[styles.stateSubtitle, { color: theme.colors.inkMuted }]}>
              {connectingHostLabel}
            </Text>
          ) : null}
        </View>
        {phase === 'connecting' ? (
          <View style={styles.bottomFooter}>
            <Pressable
              onPress={cancelConnecting}
              style={styles.textLinkButton}
              accessibilityRole="button"
              accessibilityLabel={t('common.cancel')}
            >
              <Text style={[styles.textLinkLabel, { color: theme.colors.ink }]}>
                {t('common.cancel')}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </SafeAreaView>
    );
  }

  // Screen 111 · Session expired / Device revoked
  if (phase === 'expired' && step === 'welcome') {
    return (
      <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.canvas }]}>
        <View style={styles.centeredState}>
          <MobileIcon name="shield-alert" size={34} color={theme.colors.calloutBar} />
          <Text style={[styles.stateTitle, { color: theme.colors.inkStrong, marginTop: 16 }]}>
            {t('connect.expiredTitle')}
          </Text>
          <Text style={[styles.stateSubtitle, { color: theme.colors.inkSecondary }]}>
            {t('connect.expiredBody')}
          </Text>
          {activeProfile ? (
            <Text style={[styles.hostHint, { color: theme.colors.inkMuted }]}>
              {activeProfile.hostName} · {activeProfile.endpoint}
            </Text>
          ) : null}
        </View>
        <View style={styles.bottomFooter}>
          <Button
            label={t('connect.reconnect')}
            variant="primary"
            fullWidth
            onPress={() => setReconnectSheetOpen(true)}
          />
          {profiles.length > 1 ? (
            <Pressable
              onPress={() => {
                const other = profiles.find((p) => p.profileId !== activeProfile?.profileId);
                if (other) void switchProfile(other.profileId);
              }}
              style={styles.textLinkButton}
            >
              <Text style={[styles.textLinkLabel, { color: theme.colors.inkSecondary }]}>
                {t('connect.switchRuntime')}
              </Text>
            </Pressable>
          ) : null}
        </View>

        <AppBottomSheet
          visible={reconnectSheetOpen}
          title={t('connect.reconnect')}
          onClose={() => setReconnectSheetOpen(false)}
        >
          <ListRow
            title={t('connect.scanQr')}
            icon="scan"
            showChevron
            showDivider
            onPress={() => {
              setReconnectSheetOpen(false);
              scanLockedRef.current = false;
              setStep('scan');
            }}
          />
          <ListRow
            title={t('connect.pasteCode')}
            icon="clipboard"
            showChevron
            showDivider
            onPress={() => {
              setReconnectSheetOpen(false);
              setPasteSheetOpen(true);
            }}
          />
          {(!activeProfile || !('hostId' in activeProfile)) && (
            <ListRow
              title={t('connect.reloginTitle')}
              subtitle={activeProfile?.endpoint}
              icon="server"
              showChevron
              onPress={() => {
                setReconnectSheetOpen(false);
                if (activeProfile) {
                  setRuntimeUrl(activeProfile.endpoint);
                  setAccount(activeProfile.accountEmail);
                }
                setStep('manual');
              }}
            />
          )}
        </AppBottomSheet>

        {renderPasteSheet()}
      </SafeAreaView>
    );
  }

  // Screen 110 · Connection failed
  if (phase === 'failed' && step === 'welcome') {
    const failureText =
      failure?.kind === 'tls'
        ? t('connect.failedTls')
        : failure?.kind === 'pairing'
          ? t('connect.failedPairing')
          : failure?.kind === 'auth'
            ? t('connect.failedAuth')
            : failure?.message || t('connect.failedGeneric');

    return (
      <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.canvas }]}>
        <AppBar
          title={t('connect.subtitle')}
          left={
            <IconButton
              icon="chevron-left"
              accessibilityLabel={t('common.back')}
              onPress={() => setStep('manual')}
            />
          }
        />
        <View style={styles.centeredState}>
          <MobileIcon name="wifi-off" size={34} color={theme.colors.calloutBar} />
          <Text style={[styles.stateTitle, { color: theme.colors.inkStrong, marginTop: 16 }]}>
            {t('connect.failedTitle')}
          </Text>
          <Text style={[styles.stateSubtitle, { color: theme.colors.inkSecondary }]}>
            {failureText}
          </Text>
        </View>
        <View style={styles.bottomFooter}>
          <Button
            label={t('common.retry')}
            variant="primary"
            fullWidth
            onPress={() => void retryLastConnection()}
          />
          <Pressable
            onPress={() => setStep('manual')}
            style={styles.textLinkButton}
            accessibilityRole="button"
          >
            <Text style={[styles.textLinkLabel, { color: theme.colors.ink }]}>
              {t('connect.editDetails')}
            </Text>
          </Pressable>
          {activeProfile ? (
            <Pressable
              onPress={enterOfflineMode}
              style={[styles.textLinkButton, { paddingVertical: 6 }]}
              accessibilityRole="button"
            >
              <Text style={[styles.textLinkLabel, { color: theme.colors.inkMuted }]}>
                {t('connect.viewOffline')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </SafeAreaView>
    );
  }

  // Screen 107 · Scan QR code
  if (step === 'scan') {
    const granted = cameraPermission?.granted ?? false;
    return (
      <View style={[styles.root, { backgroundColor: '#121212' }]}>
        <SafeAreaView style={styles.scanSafe}>
          <View style={styles.scanHeader}>
            <IconButton
              icon="chevron-left"
              color="#FFFFFF"
              accessibilityLabel={t('common.back')}
              onPress={() => setStep('welcome')}
            />
            <Text style={styles.scanHeaderTitle}>{t('connect.scanTitle')}</Text>
            <View style={styles.headerSpacer} />
          </View>

          <View style={styles.scanBody}>
            {granted ? (
              <View style={styles.cameraBox}>
                <CameraView
                  style={StyleSheet.absoluteFill}
                  facing="back"
                  barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                  onBarcodeScanned={handleBarcodeScanned}
                />
                <View style={styles.scanReticle}>
                  <View style={[styles.corner, styles.cornerTL]} />
                  <View style={[styles.corner, styles.cornerTR]} />
                  <View style={[styles.corner, styles.cornerBL]} />
                  <View style={[styles.corner, styles.cornerBR]} />
                  <View style={styles.scanLaser} />
                </View>
              </View>
            ) : (
              <View style={styles.permissionBox}>
                <MobileIcon name="scan" size={32} color="#FFFFFF" />
                <Text style={styles.permissionTitle}>{t('connect.cameraPermissionTitle')}</Text>
                <Text style={styles.permissionBody}>{t('connect.cameraPermissionBody')}</Text>
                <Button
                  label={t('connect.cameraPermissionAction')}
                  variant="secondary"
                  onPress={() => void requestCameraPermission()}
                />
              </View>
            )}
            <Text style={styles.scanHint}>{t('connect.scanHint')}</Text>
          </View>

          <View style={styles.scanFooter}>
            {Platform.OS === 'ios' && (
              <Pressable
                onPress={scanFromPhoto}
                style={styles.scanPasteButton}
                accessibilityRole="button"
              >
                <MobileIcon name="photo" size={16} color="#FFFFFF" />
                <Text style={styles.scanPasteLabel}>{t('connect.scanPhoto')}</Text>
              </Pressable>
            )}
            <Pressable
              onPress={() => {
                setStep('welcome');
                setPasteSheetOpen(true);
              }}
              style={styles.scanPasteButton}
              accessibilityRole="button"
            >
              <MobileIcon name="clipboard" size={16} color="#FFFFFF" />
              <Text style={styles.scanPasteLabel}>{t('connect.pasteCode')}</Text>
            </Pressable>
          </View>
        </SafeAreaView>
      </View>
    );
  }

  // Screen 108 · Manual connection
  if (step === 'manual') {
    const canSubmit = Boolean(runtimeUrl.trim() && account.trim() && password);
    return (
      <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.canvas }]}>
        <AppBar
          title={t('connect.manualTitle')}
          left={
            <IconButton
              icon="chevron-left"
              accessibilityLabel={t('common.back')}
              onPress={() => {
                if (onCancelAdding && initialMode === 'manual') onCancelAdding();
                else setStep('welcome');
              }}
            />
          }
        />
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <ScrollView contentContainerStyle={styles.formScroll} keyboardShouldPersistTaps="handled">
            <View style={styles.fieldGroup}>
              <TextField
                label={t('connect.runtimeUrl')}
                value={runtimeUrl}
                onChangeText={(value) => {
                  setRuntimeUrl(value);
                  setFormError(null);
                }}
                placeholder={t('connect.runtimeUrlPlaceholder')}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                style={[
                  theme.typography.body,
                  styles.input,
                  { color: theme.colors.ink, backgroundColor: theme.colors.surface },
                ]}
              />
            </View>

            <View style={styles.fieldGroup}>
              <TextField
                label={t('connect.account')}
                value={account}
                onChangeText={(value) => {
                  setAccount(value);
                  setFormError(null);
                }}
                placeholder={t('connect.accountPlaceholder')}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="email-address"
                style={[
                  theme.typography.body,
                  styles.input,
                  { color: theme.colors.ink, backgroundColor: theme.colors.surface },
                ]}
              />
            </View>

            <View style={styles.fieldGroup}>
              <TextField
                label={t('connect.password')}
                value={password}
                onChangeText={(value) => {
                  setPassword(value);
                  setFormError(null);
                }}
                placeholder={t('connect.passwordPlaceholder')}
                secureTextEntry={!showPassword}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  theme.typography.body,
                  styles.input,
                  { color: theme.colors.ink, backgroundColor: theme.colors.surface },
                  styles.passwordInput,
                ]}
              />
              <Pressable
                onPress={() => setShowPassword((prev) => !prev)}
                style={styles.eyeButton}
                accessibilityLabel={t(
                  showPassword ? 'connect.hidePassword' : 'connect.showPassword',
                )}
                accessibilityRole="button"
              >
                <MobileIcon
                  name={showPassword ? 'eye-off' : 'eye'}
                  size={18}
                  color={theme.colors.inkMuted}
                />
              </Pressable>
            </View>

            {formError ? (
              <Text style={[styles.formError, { color: theme.colors.danger }]}>{formError}</Text>
            ) : null}
          </ScrollView>

          <View style={styles.bottomFooter}>
            <Button
              label={t('connect.connectAction')}
              variant="primary"
              fullWidth
              disabled={!canSubmit}
              onPress={() => void handleSubmitManual()}
            />
          </View>
        </KeyboardAvoidingView>
      </SafeAreaView>
    );
  }

  function renderPasteSheet() {
    return (
      <AppBottomSheet
        visible={pasteSheetOpen}
        title={t('connect.pasteTitle')}
        onClose={() => setPasteSheetOpen(false)}
      >
        <View style={styles.pasteSheetContent}>
          <TextField
            accessibilityLabel={t('connect.pasteTitle')}
            value={pasteValue}
            onChangeText={setPasteValue}
            placeholder={t('connect.pastePlaceholder')}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.pasteInput, { color: theme.colors.ink }]}
          />
          <Pressable
            onPress={pasteFromClipboard}
            style={styles.clipboardButton}
            accessibilityRole="button"
          >
            <MobileIcon name="clipboard" size={15} color={theme.colors.inkSecondary} />
            <Text style={[styles.clipboardLabel, { color: theme.colors.inkSecondary }]}>
              {t('connect.pasteFromClipboard')}
            </Text>
          </Pressable>

          {parsedPaste.ticket ? (
            <View
              style={[
                styles.ticketPreview,
                { backgroundColor: theme.colors.drawerActive, borderColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.ticketHost, { color: theme.colors.inkStrong }]}>
                {t('connect.pasteValidHost', { host: parsedPaste.ticket.hostName })}
              </Text>
              <Text style={[styles.ticketMeta, { color: theme.colors.inkSecondary }]}>
                {'hostId' in parsedPaste.ticket
                  ? (parsedPaste.ticket.directUrl ?? parsedPaste.ticket.relayUrl)
                  : parsedPaste.ticket.endpoints[0]}
              </Text>
              {'hostId' in parsedPaste.ticket ? (
                <StatusLabel
                  tone="neutral"
                  icon="shield"
                  label={t(parsedPaste.ticket.directUrl ? 'connect.directE2ee' : 'connect.hubE2ee')}
                />
              ) : (
                <Text style={[styles.ticketTrust, { color: theme.colors.calloutBar }]}>
                  {parsedPaste.ticket.trustMode === 'pin'
                    ? t('connect.pasteTrustPin')
                    : t('connect.pasteTrustCa')}
                </Text>
              )}
            </View>
          ) : parsedPaste.error ? (
            <Text style={[styles.formError, { color: theme.colors.danger }]}>
              {parsedPaste.error}
            </Text>
          ) : null}

          <View style={styles.pasteSubmitWrap}>
            <Button
              label={t('connect.connectAction')}
              variant="primary"
              fullWidth
              disabled={!parsedPaste.ticket}
              onPress={() => void handleSubmitPaste()}
            />
          </View>
        </View>
      </AppBottomSheet>
    );
  }

  // Screen 106 · First launch / Welcome
  return (
    <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.canvas }]}>
      <View style={styles.topUtilityRow}>
        {onCancelAdding ? (
          <IconButton
            icon="chevron-left"
            accessibilityLabel={t('common.back')}
            onPress={onCancelAdding}
          />
        ) : (
          <View style={styles.headerSpacer} />
        )}
        {onOpenWorkbench ? (
          <IconButton
            icon="workbench"
            size={18}
            color={theme.colors.inkMuted}
            accessibilityLabel={t('nav.workbench')}
            onPress={onOpenWorkbench}
          />
        ) : null}
      </View>

      <ScrollView
        contentContainerStyle={styles.welcomeBody}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.brandBlock}>
          <HaiAvatar size={132} unclipped />
          <Text style={[styles.brandWordmark, { color: theme.colors.inkStrong }]}>
            {t('brand')}
          </Text>
          <Text style={[styles.brandSubtitle, { color: theme.colors.inkMuted }]}>
            {t('connect.subtitle')}
          </Text>
        </View>

        {profiles.length > 0 ? (
          <View style={styles.savedProfilesBox}>
            <SectionHeader label={t('connect.savedRuntimes')} />
            {profiles.map((profile, idx) => (
              <ListRow
                key={profile.profileId}
                title={profile.hostName}
                subtitle={`${'hostId' in profile ? t(profile.transportKind === 'hub' ? 'connect.hubE2ee' : 'connect.directE2ee') + ' · ' : ''}${profile.accountEmail} · ${profile.endpoint}`}
                icon="server"
                showChevron
                showDivider={idx < profiles.length - 1}
                onPress={() => void switchProfile(profile.profileId)}
              />
            ))}
          </View>
        ) : null}
      </ScrollView>

      <View style={styles.bottomFooter}>
        <Button
          label={t('connect.scanQr')}
          leadingIcon="scan"
          variant="primary"
          fullWidth
          onPress={() => {
            scanLockedRef.current = false;
            setStep('scan');
          }}
        />
        {Platform.OS === 'ios' && (
          <>
            <View style={styles.buttonGap} />
            <Button
              label={t('connect.scanPhoto')}
              leadingIcon="photo"
              variant="outline"
              fullWidth
              onPress={scanFromPhoto}
            />
          </>
        )}
        <View style={styles.buttonGap} />
        <Button
          label={t('connect.connectManually')}
          variant="outline"
          fullWidth
          onPress={() => setStep('manual')}
        />
        <Pressable
          onPress={() => setPasteSheetOpen(true)}
          style={styles.textLinkButton}
          accessibilityRole="button"
        >
          <Text style={[styles.textLinkLabel, { color: theme.colors.inkMuted }]}>
            {t('connect.pasteCode')}
          </Text>
        </Pressable>
      </View>

      {renderPasteSheet()}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  flex: { flex: 1 },
  topUtilityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingTop: 4,
  },
  headerSpacer: {
    width: 40,
    height: 40,
  },
  welcomeBody: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  brandBlock: {
    alignItems: 'center',
    paddingVertical: 24,
  },
  brandWordmark: {
    fontSize: 28,
    fontWeight: '700',
    letterSpacing: -0.6,
    marginTop: 14,
  },
  brandSubtitle: {
    fontSize: 15,
    marginTop: 8,
  },
  savedProfilesBox: {
    marginTop: 24,
  },
  bottomFooter: {
    paddingHorizontal: 20,
    paddingBottom: 18,
    paddingTop: 10,
  },
  buttonGap: { height: 10 },
  textLinkButton: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
  },
  textLinkLabel: {
    fontSize: 14,
    fontWeight: '500',
  },
  centeredState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
  },
  stateTitle: {
    fontSize: 20,
    fontWeight: '700',
    textAlign: 'center',
    letterSpacing: -0.3,
  },
  stateSubtitle: {
    fontSize: 15,
    lineHeight: 22,
    textAlign: 'center',
    marginTop: 8,
  },
  hostHint: {
    fontSize: 13,
    marginTop: 10,
    textAlign: 'center',
  },
  formScroll: {
    paddingHorizontal: 20,
    paddingTop: 20,
    paddingBottom: 24,
  },
  fieldGroup: {
    marginBottom: 18,
  },
  input: { minHeight: 48 },
  passwordInput: { paddingRight: 48 },
  eyeButton: {
    position: 'absolute',
    bottom: 2,
    right: 2,
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  formError: {
    fontSize: 13,
    lineHeight: 18,
    marginTop: 6,
  },
  scanSafe: {
    flex: 1,
    justifyContent: 'space-between',
  },
  scanHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    height: 48,
  },
  scanHeaderTitle: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '600',
  },
  scanBody: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  cameraBox: {
    width: 268,
    height: 268,
    borderRadius: 20,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#1E1E1E',
  },
  scanReticle: {
    width: 224,
    height: 224,
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center',
  },
  corner: {
    position: 'absolute',
    width: 26,
    height: 26,
    borderColor: '#FFFFFF',
  },
  cornerTL: { top: 0, left: 0, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 8 },
  cornerTR: { top: 0, right: 0, borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: 8 },
  cornerBL: {
    bottom: 0,
    left: 0,
    borderBottomWidth: 3,
    borderLeftWidth: 3,
    borderBottomLeftRadius: 8,
  },
  cornerBR: {
    bottom: 0,
    right: 0,
    borderBottomWidth: 3,
    borderRightWidth: 3,
    borderBottomRightRadius: 8,
  },
  scanLaser: {
    width: '92%',
    height: 2,
    backgroundColor: '#2F8F4E',
    opacity: 0.9,
  },
  permissionBox: {
    alignItems: 'center',
    padding: 24,
    gap: 12,
  },
  permissionTitle: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '600',
    marginTop: 6,
  },
  permissionBody: {
    color: '#CCCCCC',
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
    marginBottom: 6,
  },
  scanHint: {
    color: '#D4D4D4',
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
    marginTop: 24,
    maxWidth: 280,
  },
  scanFooter: {
    gap: 8,
    alignItems: 'center',
    paddingBottom: 24,
  },
  scanPasteButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 18,
    paddingVertical: 11,
    borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.14)',
  },
  scanPasteLabel: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '500',
  },
  pasteSheetContent: {
    paddingHorizontal: 20,
    paddingBottom: 12,
  },
  pasteInput: {
    minHeight: 84,
    fontSize: 13,
    textAlignVertical: 'top',
  },
  clipboardButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-start',
    paddingVertical: 10,
  },
  clipboardLabel: {
    fontSize: 13,
    fontWeight: '500',
  },
  ticketPreview: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    marginTop: 4,
    gap: 3,
  },
  ticketHost: {
    fontSize: 14,
    fontWeight: '600',
  },
  ticketMeta: {
    fontSize: 13,
  },
  ticketTrust: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: 2,
  },
  pasteSubmitWrap: {
    marginTop: 14,
  },
});
