import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocale } from '../../i18n/locale';
import { Button, IconButton, MobileIcon } from '../../ui';
import { pairingCameraLens } from '../../transport/hub-crypto';
import { cameraZoom, dragThreshold, dragZoom, reticleSize } from './scan-controls';

export function PairingScanner({
  onBack,
  onCode,
  onPhoto,
  onPaste,
}: {
  onBack(): void;
  onCode(data: string): void;
  onPhoto(): void;
  onPaste(): void;
}) {
  const { t } = useLocale();
  const [permission, requestPermission, refreshPermission] = useCameraPermissions();
  const [unavailable, setUnavailable] = useState(false);
  const [useDefaultLens, setUseDefaultLens] = useState(false);
  const [size, setSize] = useState(0);
  const [zoom, setZoom] = useState(0);
  const zoomRef = useRef(0);
  const start = useRef(0);
  const height = useRef(0);
  const lens = useMemo(
    () =>
      Platform.OS === 'ios' && permission?.granted && !useDefaultLens
        ? pairingCameraLens()
        : undefined,
    [permission?.granted, useDefaultLens],
  );
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refreshPermission();
    });
    return () => sub.remove();
  }, [refreshPermission]);
  const changeZoom = (value: number) => {
    zoomRef.current = cameraZoom(value);
    setZoom(zoomRef.current);
  };
  const zoomGesture = useMemo(() => {
    const pan = Gesture.Pan()
      .runOnJS(true)
      .maxPointers(1)
      .activeOffsetY([-dragThreshold, dragThreshold])
      .failOffsetX([-18, 18])
      .onStart(() => {
        start.current = zoomRef.current;
      })
      .onUpdate(({ translationY, numberOfPointers }) => {
        if (numberOfPointers === 1)
          changeZoom(dragZoom(start.current, translationY, height.current));
      });
    const reset = Gesture.Tap()
      .runOnJS(true)
      .numberOfTaps(2)
      .maxDistance(dragThreshold)
      .maxDuration(250)
      .maxDelay(300)
      .onEnd((_, success) => {
        if (success) changeZoom(0);
      });
    return Gesture.Race(pan, reset);
  }, []);
  const allowed = permission?.granted && !unavailable;
  return (
    <SafeAreaView style={styles.root}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <IconButton
          icon="chevron-left"
          color="white"
          accessibilityLabel={t('common.back')}
          onPress={onBack}
        />
        <Text style={styles.title}>{t('connect.scanTitle')}</Text>
        <View style={{ width: 40 }} />
      </View>
      {allowed ? (
        <GestureDetector gesture={zoomGesture}>
          <View
            style={styles.preview}
            accessible
            accessibilityLabel={t('connect.zoom')}
            accessibilityHint={t('connect.scanHint')}
            accessibilityRole="adjustable"
            accessibilityValue={{ min: 0, max: 100, now: Math.round(zoom * 100) }}
            accessibilityActions={[
              { name: 'increment' },
              { name: 'decrement' },
              { name: 'activate', label: t('connect.zoomReset') },
            ]}
            onAccessibilityAction={({ nativeEvent: { actionName } }) => {
              if (actionName === 'activate') changeZoom(0);
              else if (actionName === 'increment') changeZoom(zoom + 0.08);
              else if (actionName === 'decrement') changeZoom(zoom - 0.08);
            }}
            onLayout={({ nativeEvent: { layout } }) => {
              height.current = layout.height;
              setSize(reticleSize(layout.width, layout.height));
            }}
          >
            <CameraView
              style={StyleSheet.absoluteFill}
              facing="back"
              zoom={zoom}
              {...(lens ? { selectedLens: lens } : {})}
              onMountError={() => {
                if (lens) setUseDefaultLens(true);
                else setUnavailable(true);
              }}
              key={lens ?? 'default'}
              barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
              onBarcodeScanned={({ data }) => onCode(data)}
            />
            <View pointerEvents="none" style={{ width: size, height: size }}>
              <View style={[styles.corner, styles.topLeft]} />
              <View style={[styles.corner, styles.topRight]} />
              <View style={[styles.corner, styles.bottomLeft]} />
              <View style={[styles.corner, styles.bottomRight]} />
            </View>
          </View>
        </GestureDetector>
      ) : (
        <View style={styles.permission}>
          <MobileIcon name="scan" size={32} color="white" />
          <Text style={styles.title}>
            {t(unavailable ? 'connect.cameraUnavailable' : 'connect.cameraPermissionTitle')}
          </Text>
          <Text style={styles.hint}>{t('connect.cameraPermissionBody')}</Text>
          {!unavailable && (
            <Button
              variant="secondary"
              label={t(
                permission?.canAskAgain === false
                  ? 'connect.openSettings'
                  : 'connect.cameraPermissionAction',
              )}
              onPress={() => {
                if (permission?.canAskAgain === false) void Linking.openSettings();
                else void requestPermission();
              }}
            />
          )}
        </View>
      )}
      {allowed && <Text style={styles.hint}>{t('connect.scanHint')}</Text>}
      <View style={styles.footer}>
        <Pressable accessibilityRole="button" style={styles.action} onPress={onPhoto}>
          <MobileIcon name="photo" size={16} color="white" />
          <Text style={styles.label}>{t('connect.scanPhoto')}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={styles.action} onPress={onPaste}>
          <MobileIcon name="clipboard" size={16} color="white" />
          <Text style={styles.label}>{t('connect.pasteCode')}</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#121212' },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 12,
    height: 50,
  },
  title: { fontSize: 17, fontWeight: '600', color: 'white', textAlign: 'center' },
  preview: {
    flex: 1,
    marginHorizontal: 10,
    marginBottom: 12,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 16,
    backgroundColor: '#202020',
    overflow: 'hidden',
  },
  corner: { position: 'absolute', width: 32, height: 32, borderColor: 'white' },
  topLeft: { top: 0, left: 0, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 10 },
  topRight: { top: 0, right: 0, borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: 10 },
  bottomLeft: {
    bottom: 0,
    left: 0,
    borderBottomWidth: 3,
    borderLeftWidth: 3,
    borderBottomLeftRadius: 10,
  },
  bottomRight: {
    bottom: 0,
    right: 0,
    borderBottomWidth: 3,
    borderRightWidth: 3,
    borderBottomRightRadius: 10,
  },
  permission: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
    gap: 12,
  },
  hint: {
    color: '#D4D4D4',
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
    paddingHorizontal: 18,
  },
  footer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
  },
  action: {
    flexDirection: 'row',
    minHeight: 44,
    paddingHorizontal: 10,
    gap: 6,
    alignItems: 'center',
  },
  label: { fontSize: 14, fontWeight: '500', color: 'white' },
});
