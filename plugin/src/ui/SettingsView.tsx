import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  PERM_FILE_READ,
  PERM_FILE_WRITE,
  PERM_INTERNET,
  type ControllerSnapshot,
} from '../core/controller';
import { formatOriginHost } from '../core/origin';
import { EINK, sharedStyles } from './theme';

interface SettingsViewProps {
  snap: ControllerSnapshot;
  permissions: { internet: number; fileRead: number; fileWrite: number };
  onCheckHealth: (origin: string) => Promise<void>;
  onPair: (origin: string, code: string, deviceName: string) => Promise<void>;
  onUnpair: () => Promise<void>;
  onRequestPermission: (perm: string, rationale: string) => Promise<void>;
}

function permLabel(status: number): string {
  if (status === 2) return 'Sempre consentito';
  if (status === 1) return 'Consentito questa volta';
  return 'Non concesso';
}

export function SettingsView({
  snap,
  permissions,
  onCheckHealth,
  onPair,
  onUnpair,
  onRequestPermission,
}: SettingsViewProps): React.JSX.Element {
  const [origin, setOrigin] = useState(snap.auth?.origin ?? 'https://machine.example.ts.net:8443');
  const [code, setCode] = useState('');
  const [deviceName, setDeviceName] = useState(snap.auth?.deviceName ?? 'Nomad');
  const [localError, setLocalError] = useState<string | null>(null);
  const [healthStatus, setHealthStatus] = useState<string | null>(null);

  const handleHealth = async () => {
    setLocalError(null);
    setHealthStatus('Verifica in corso…');
    try {
      await onCheckHealth(origin);
      setHealthStatus('Server Manual raggiungibile via HTTPS.');
    } catch (err) {
      setHealthStatus(null);
      setLocalError(err instanceof Error ? err.message : 'Server non raggiungibile');
    }
  };

  const handlePair = async () => {
    setLocalError(null);
    if (!code.trim()) {
      setLocalError('Inserisci il codice dispositivo generato da `manual pair`.');
      return;
    }
    try {
      await onPair(origin, code, deviceName);
      setCode('');
      setHealthStatus(null);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Associazione non riuscita');
    }
  };

  const handleUnpair = async () => {
    setLocalError(null);
    try {
      await onUnpair();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Dissociazione non riuscita');
    }
  };

  const handleRequestPermission = async (perm: string, rationale: string) => {
    setLocalError(null);
    try {
      await onRequestPermission(perm, rationale);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Richiesta permesso non riuscita');
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.scroll}>
      {snap.auth ? (
        <View style={sharedStyles.card}>
          <Text style={sharedStyles.eyebrow}>DISPOSITIVO ASSOCIATO</Text>
          <Text style={sharedStyles.sectionTitle}>{formatOriginHost(snap.auth.origin)}</Text>
          <Text style={sharedStyles.mutedText}>
            Origine vincolata: {snap.auth.origin}
          </Text>
          <Text style={sharedStyles.mutedText}>
            ID dispositivo: {snap.auth.deviceId} · Stato:{' '}
            {snap.auth.revoked ? 'Revocato (riassocia)' : 'Attivo'}
          </Text>
          <View style={styles.spacer} />
          <Pressable style={sharedStyles.secondaryBtn} onPress={handleUnpair}>
            <Text style={sharedStyles.secondaryBtnText}>Dissocia dispositivo</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={sharedStyles.card}>
        <Text style={sharedStyles.eyebrow}>ASSOCIAZIONE HTTPS</Text>
        <Text style={sharedStyles.sectionTitle}>
          {snap.auth ? 'Riassocia o cambia server' : 'Collega server Manual'}
        </Text>
        <Text style={sharedStyles.mutedText}>
          Esegui `manual pair` sul computer per ottenere un codice monouso valido 10 minuti.
        </Text>

        <Text style={styles.label}>Indirizzo HTTPS del server</Text>
        <TextInput
          style={styles.input}
          value={origin}
          onChangeText={setOrigin}
          placeholder="https://machine.example.ts.net:8443"
          placeholderTextColor={EINK.muted}
          autoCapitalize="none"
          autoCorrect={false}
        />

        <Text style={styles.label}>Codice dispositivo</Text>
        <TextInput
          style={styles.input}
          value={code}
          onChangeText={setCode}
          placeholder="HA6S-JSAY"
          placeholderTextColor={EINK.muted}
          autoCapitalize="characters"
          autoCorrect={false}
        />

        <Text style={styles.label}>Nome dispositivo</Text>
        <TextInput
          style={styles.input}
          value={deviceName}
          onChangeText={setDeviceName}
          placeholder="Nomad"
          placeholderTextColor={EINK.muted}
        />

        {localError ? <Text style={styles.errorText}>{localError}</Text> : null}
        {healthStatus ? <Text style={styles.okText}>{healthStatus}</Text> : null}

        <View style={[sharedStyles.row, styles.spacer]}>
          <Pressable
            style={[sharedStyles.primaryBtn, snap.busy && sharedStyles.disabledBtn]}
            disabled={snap.busy}
            onPress={handlePair}
          >
            <Text style={sharedStyles.primaryBtnText}>
              {snap.busy ? 'Associazione…' : 'Associa'}
            </Text>
          </Pressable>
          <Pressable style={sharedStyles.secondaryBtn} onPress={handleHealth}>
            <Text style={sharedStyles.secondaryBtnText}>Verifica HTTPS</Text>
          </Pressable>
        </View>
      </View>

      <View style={sharedStyles.card}>
        <Text style={sharedStyles.eyebrow}>PERMESSI SUPERNOTE</Text>
        <Text style={sharedStyles.mutedText}>
          Manual dichiara i permessi nel manifest e li richiede solo quando servono.
        </Text>

        {[
          {
            key: PERM_INTERNET,
            title: 'Rete HTTPS (INTERNET)',
            status: permissions.internet,
            rationale: 'Serve per associare il Nomad e comunicare con il server Manual via HTTPS.',
          },
          {
            key: PERM_FILE_READ,
            title: 'Lettura file (FILE:READ)',
            status: permissions.fileRead,
            rationale: 'Serve per acquisire la pagina corrente o i tratti DOC quando premi Invia.',
          },
          {
            key: PERM_FILE_WRITE,
            title: 'Scrittura note dedicate (FILE:WRITE)',
            status: permissions.fileWrite,
            rationale:
              'Serve per creare nuovi fogli annotabili in Note/Manual senza toccare i tuoi originali.',
          },
        ].map((item) => (
          <View key={item.key} style={styles.permRow}>
            <View style={styles.flex1}>
              <Text style={sharedStyles.bodyText}>{item.title}</Text>
              <Text style={sharedStyles.mutedText}>{permLabel(item.status)}</Text>
            </View>
            <Pressable
              style={sharedStyles.secondaryBtn}
              onPress={() => handleRequestPermission(item.key, item.rationale)}
            >
              <Text style={sharedStyles.secondaryBtnText}>Richiedi</Text>
            </Pressable>
          </View>
        ))}
      </View>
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
    fontSize: 13,
    fontWeight: '700',
    color: EINK.fg,
    marginTop: 12,
    marginBottom: 4,
  },
  input: {
    borderWidth: 1.5,
    borderColor: EINK.border,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    color: EINK.fg,
    backgroundColor: EINK.bg,
  },
  errorText: {
    marginTop: 10,
    fontSize: 14,
    fontWeight: '700',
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
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: EINK.hairline,
    marginTop: 8,
  },
});
