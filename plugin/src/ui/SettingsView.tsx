import React, { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import {
  isManualCloudOrigin,
  PERM_FILE_READ,
  PERM_FILE_WRITE,
  PERM_INTERNET,
  type ControllerSnapshot,
} from "../core/controller";
import { getErrorMessage, isErrorValue } from "../core/errors";
import { formatOriginHost } from "../core/origin";
import { EINK, sharedStyles } from "./theme";

interface SettingsViewProps {
  snap: ControllerSnapshot;
  permissions: { internet: number; fileRead: number; fileWrite: number };
  onCheckHealth: (origin: string) => Promise<void>;
  onPair: (origin: string, code: string, deviceName: string) => Promise<void>;
  onUnpair: () => Promise<void>;
  onRequestPermission: (perm: string, rationale: string) => Promise<void>;
}

function permLabel(status: number): string {
  if (status === 2) return "Always allowed";

  if (status === 1) return "Allowed this time";

  return "Not granted";
}

function pairingError(cause: unknown): string {
  if (isErrorValue(cause)) {
    if ("status" in cause && cause.status === 429)
      return "Too many attempts. Wait before trying again with a fresh code.";

    if ("code" in cause && cause.code === "invalid_pairing_code") {
      return "Pairing code is invalid, used or expired. Ask your agent for a new code.";
    }

    if ("isNetworkError" in cause && cause.isNetworkError === true)
      return "Could not reach Manual. Check Wi-Fi and the server URL, then try again.";
  }

  return getErrorMessage(cause, "Pairing failed");
}

export function SettingsView({
  snap,
  permissions,
  onCheckHealth,
  onPair,
  onUnpair,
  onRequestPermission,
}: SettingsViewProps): React.JSX.Element {
  const [advanced, setAdvanced] = useState(false);
  const [customOrigin, setOrigin] = useState<string>();
  const origin = customOrigin ?? snap.pairingOrigin;
  const hosted = isManualCloudOrigin(origin);
  const [pairing, setPairing] = useState(false);
  const [code, setCode] = useState("");
  const [customName, setDeviceName] = useState<string>();
  const deviceName = customName ?? snap.auth?.deviceName ?? "Nomad";
  const [localError, setLocalError] = useState<string | null>(null);
  const [healthStatus, setHealthStatus] = useState<string | null>(null);

  if (!snap.initialized && !snap.stateLoadFailed) {
    return <Text style={sharedStyles.bodyText}>Loading saved settings…</Text>;
  }

  const busy = pairing || snap.busy || healthStatus === "Checking…";
  const canPair = !busy && code.trim() !== "" && origin.trim() !== "";

  const handleHealth = async () => {
    setLocalError(null);
    setHealthStatus("Checking…");

    try {
      await onCheckHealth(origin);
      setHealthStatus("Manual server reachable over HTTPS.");
    } catch (err) {
      setHealthStatus(null);
      setLocalError(getErrorMessage(err, "Server unreachable"));
    }
  };

  const handlePair = async () => {
    setLocalError(null);
    setHealthStatus(null);
    setPairing(true);

    try {
      await onPair(origin, code, deviceName);
      setCode("");
    } catch (err) {
      setLocalError(pairingError(err));
    } finally {
      setPairing(false);
    }
  };

  const handleUnpair = async () => {
    setLocalError(null);

    try {
      await onUnpair();
    } catch (err) {
      setLocalError(getErrorMessage(err, "Unpairing failed"));
    }
  };

  const handleRequestPermission = async (perm: string, rationale: string) => {
    setLocalError(null);

    try {
      await onRequestPermission(perm, rationale);
    } catch (err) {
      setLocalError(getErrorMessage(err, "Permission request failed"));
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
      <View style={sharedStyles.card}>
        <Text style={sharedStyles.sectionTitle}>
          {!snap.auth || snap.auth.revoked ? "Pair with Manual" : "Device"}
        </Text>
        {snap.auth?.revoked ? (
          <Text style={styles.errorText}>
            Access was revoked. Pair again with a new code. Old queued items stay blocked.
          </Text>
        ) : snap.auth ? (
          <>
            <Text style={sharedStyles.bodyText}>
              {snap.auth.deviceName} · {formatOriginHost(snap.auth.origin)}
            </Text>
            <Text style={styles.label}>Pair again or switch workspace</Text>
          </>
        ) : null}
        <Text style={sharedStyles.mutedText}>Enter the one-time code from your agent.</Text>
        {snap.stateLoadFailed ? (
          <Text style={styles.errorText}>
            Couldn’t load saved settings. Reopen Manual to try again.
          </Text>
        ) : null}

        {!snap.auth || snap.auth.revoked || advanced ? (
          <>
            <Text style={styles.label}>Server address · HTTPS</Text>
            <TextInput
              style={styles.input}
              value={origin}
              editable={!busy}
              onChangeText={(value) => {
                setOrigin(value);
                setLocalError(null);
                setHealthStatus(null);
              }}
              placeholder="https://manual.example.com"
              placeholderTextColor={EINK.muted}
              autoCapitalize="none"
              autoCorrect={false}
            />

            <Text style={sharedStyles.mutedText}>
              {hosted ? "Manual Cloud · private alpha" : "Custom server"}
            </Text>
          </>
        ) : (
          <Text style={sharedStyles.mutedText}>Server: {origin}</Text>
        )}
        <Text style={styles.label}>Device code</Text>
        <TextInput
          style={styles.input}
          value={code}
          editable={!busy}
          onChangeText={(value) => {
            setCode(value);
            setLocalError(null);
          }}
          placeholder={hosted ? "7K2M9Q-ABCD-EFGH" : "HA6S-JSAY"}
          placeholderTextColor={EINK.muted}
          autoCapitalize="characters"
          autoCorrect={false}
        />

        {localError ? <Text style={styles.errorText}>{localError}</Text> : null}
        {healthStatus ? <Text style={styles.okText}>{healthStatus}</Text> : null}

        <View style={[sharedStyles.row, styles.spacer]}>
          <Pressable
            style={[
              sharedStyles.primaryBtn,
              styles.pair,
              !canPair && !pairing && sharedStyles.disabledBtn,
            ]}
            disabled={!canPair}
            onPress={handlePair}
          >
            <Text style={sharedStyles.primaryBtnText}>{pairing ? "Pairing…" : "Pair"}</Text>
          </Pressable>
        </View>
      </View>

      <Pressable
        accessibilityState={{ expanded: advanced }}
        style={sharedStyles.secondaryBtn}
        onPress={() => setAdvanced(!advanced)}
      >
        <Text style={sharedStyles.secondaryBtnText}>{advanced ? "Hide advanced" : "Advanced"}</Text>
      </Pressable>
      {advanced ? (
        <View style={styles.spacer}>
          <View style={sharedStyles.card}>
            <Pressable style={sharedStyles.secondaryBtn} disabled={busy} onPress={handleHealth}>
              <Text style={sharedStyles.secondaryBtnText}>Check HTTPS</Text>
            </Pressable>
            <Text style={styles.label}>Device name</Text>
            <TextInput
              style={styles.input}
              value={deviceName}
              editable={!busy}
              onChangeText={setDeviceName}
              placeholder="Nomad"
              placeholderTextColor={EINK.muted}
            />
          </View>
          {snap.auth ? (
            <View style={sharedStyles.card}>
              <Text style={sharedStyles.eyebrow}>PAIRED DEVICE</Text>
              <Text style={sharedStyles.sectionTitle}>{formatOriginHost(snap.auth.origin)}</Text>
              <Text style={sharedStyles.mutedText}>Pinned origin: {snap.auth.origin}</Text>
              <Text style={sharedStyles.mutedText}>
                Device ID: {snap.auth.deviceId} · Status:{" "}
                {snap.auth.revoked ? "Revoked (pair again)" : "Active"}
              </Text>
              <View style={styles.spacer} />
              <Pressable style={sharedStyles.secondaryBtn} disabled={busy} onPress={handleUnpair}>
                <Text style={sharedStyles.secondaryBtnText}>Unpair device</Text>
              </Pressable>
            </View>
          ) : null}

          <View style={sharedStyles.card}>
            <Text style={sharedStyles.eyebrow}>SUPERNOTE PERMISSIONS</Text>
            <Text style={sharedStyles.mutedText}>
              Manual declares permissions in its manifest and requests them only when needed.
            </Text>

            {[
              {
                key: PERM_INTERNET,
                title: "HTTPS network (INTERNET)",
                status: permissions.internet,
                rationale:
                  "Needed to pair Nomad and communicate with the Manual server over HTTPS.",
              },
              {
                key: PERM_FILE_READ,
                title: "Read files (FILE:READ)",
                status: permissions.fileRead,
                rationale: "Needed to capture the page or handwriting you choose to send.",
              },
              {
                key: PERM_FILE_WRITE,
                title: "Save PDFs and notes (FILE:WRITE)",
                status: permissions.fileWrite,
                rationale:
                  "Needed to save plan PDFs and create notes you can write on without changing your originals.",
              },
            ].map((item) => (
              <View key={item.key} style={styles.permRow}>
                <View style={styles.flex1}>
                  <Text style={sharedStyles.bodyText}>{item.title}</Text>
                  <Text style={sharedStyles.mutedText}>{permLabel(item.status)}</Text>
                </View>
                {item.status === 0 ? (
                  <Pressable
                    style={sharedStyles.secondaryBtn}
                    onPress={() => handleRequestPermission(item.key, item.rationale)}
                  >
                    <Text style={sharedStyles.secondaryBtnText}>Request</Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
          </View>
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: 16,
    paddingBottom: 32,
  },
  flex1: {
    flex: 1,
  },
  spacer: {
    marginTop: 12,
  },
  label: {
    fontSize: 15,
    fontWeight: "700",
    color: EINK.fg,
    marginTop: 12,
    marginBottom: 4,
  },
  pair: { minWidth: 150, minHeight: 52 },
  input: {
    minHeight: 50,
    borderWidth: 1.5,
    borderColor: EINK.border,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 17,
    color: EINK.fg,
    backgroundColor: EINK.bg,
  },
  errorText: {
    marginTop: 10,
    fontSize: 14,
    fontWeight: "700",
    color: EINK.fg,
    borderLeftWidth: 3,
    borderLeftColor: EINK.fg,
    paddingLeft: 8,
  },
  okText: {
    marginTop: 10,
    fontSize: 14,
    color: EINK.muted,
  },
  permRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: EINK.hairline,
    marginTop: 8,
  },
});
