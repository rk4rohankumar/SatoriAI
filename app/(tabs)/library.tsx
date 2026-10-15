import { useEffect, useState } from 'react';
import { Alert, FlatList, Pressable, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { supabase } from '@/src/db/supabase';
import type { Database } from '@/src/db/types';
import { useTheme } from '@/src/theme';
import { Button, EmptyState, IconButton, Surface, Text } from '@/src/ui';

type Doc = Database['public']['Tables']['documents']['Row'];

const SUPABASE_URL = process.env.EXPO_PUBLIC_SUPABASE_URL!;
const SUPABASE_ANON = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY!;

const STATUS_LABEL: Record<Doc['status'] & string, string> = {
  pending: 'Queued',
  processing: 'Indexing',
  ready: 'Ready',
  error: 'Error',
};

/** Storage object keys stay ASCII-safe; the original name lives in the DB row. */
function safeKey(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'file';
}

async function startIngest(documentId: string) {
  const { error } = await supabase.functions.invoke('ingest-doc', { body: { document_id: documentId } });
  if (error) Alert.alert('Indexing failed', error.message);
}

export default function Library() {
  const { c, s } = useTheme();
  const [docs, setDocs] = useState<Doc[]>([]);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);

  const load = async () => {
    setLoading(true);
    const { data } = await supabase
      .from('documents')
      .select('*')
      .order('created_at', { ascending: false });
    setDocs(data ?? []);
    setLoading(false);
  };

  useEffect(() => {
    load();
    const ch = supabase
      .channel('docs-rt')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'documents' },
        () => load(),
      )
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
  }, []);

  const upload = async () => {
    const pick = await DocumentPicker.getDocumentAsync({
      type: ['application/pdf', 'text/plain', 'text/markdown'],
      copyToCacheDirectory: true,
    });
    if (pick.canceled || !pick.assets?.[0]) return;
    const file = pick.assets[0];
    setUploading(true);

    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const session = sessionData.session;
      if (!session) throw new Error('Not signed in');

      const path = `${session.user.id}/${Date.now()}_${safeKey(file.name)}`;
      const mime = file.mimeType ?? 'application/octet-stream';

      // Native streaming upload straight from the file URI — never reads the
      // whole document into the JS heap (base64 + atob tripled memory before).
      const res = await FileSystem.uploadAsync(
        `${SUPABASE_URL}/storage/v1/object/documents/${path}`,
        file.uri,
        {
          httpMethod: 'POST',
          uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
          headers: {
            Authorization: `Bearer ${session.access_token}`,
            apikey: SUPABASE_ANON,
            'Content-Type': mime,
            'x-upsert': 'false',
          },
        },
      );
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`upload ${res.status}: ${res.body.slice(0, 200)}`);
      }

      const { data: doc, error: insErr } = await supabase
        .from('documents')
        .insert({
          user_id: session.user.id,
          filename: file.name,
          mime,
          size_bytes: file.size ?? null,
          storage_path: path,
          status: 'pending',
        })
        .select()
        .single();
      if (insErr) throw insErr;
      if (doc) void startIngest(doc.id);
    } catch (e) {
      Alert.alert('Upload failed', e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
    }
  };

  const onDocPress = (doc: Doc) => {
    if (doc.status !== 'error' && doc.status !== 'ready') return;
    Alert.alert(
      doc.status === 'error' ? 'Re-index document?' : 'Re-index document?',
      doc.status === 'error' ? (doc.error ?? 'Indexing failed last time.') : 'Rebuild its search index.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Re-index', onPress: () => void startIngest(doc.id) },
      ],
    );
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }} edges={['top', 'left', 'right']}>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingHorizontal: s['5'],
          paddingTop: s['3'],
          paddingBottom: s['4'],
        }}
      >
        <Text variant="display" style={{ fontSize: 28, lineHeight: 32 }}>
          library
        </Text>
        <IconButton
          icon="paperclip"
          accessibilityLabel="Upload document"
          variant="soft"
          disabled={uploading}
          onPress={upload}
        />
      </View>

      {loading && docs.length === 0 ? (
        <View style={{ padding: s['5'] }}>
          <Text variant="meta" color="fgMuted">
            Loading…
          </Text>
        </View>
      ) : docs.length === 0 ? (
        <EmptyState
          title="bring your sources"
          body="Upload PDFs, notes, or text. They become searchable context the cloud model can ground its answers in."
          action={
            <Button
              label="Upload a document"
              onPress={upload}
              loading={uploading}
              size="lg"
            />
          }
        />
      ) : (
        <FlatList
          data={docs}
          keyExtractor={(d) => d.id}
          contentContainerStyle={{ paddingHorizontal: s['5'], paddingBottom: s['7'] }}
          ItemSeparatorComponent={() => <View style={{ height: s['2'] }} />}
          renderItem={({ item }) => (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${item.filename}, ${STATUS_LABEL[item.status ?? 'pending']}`}
              accessibilityHint={
                item.status === 'error' || item.status === 'ready' ? 'Double tap to re-index' : undefined
              }
              onPress={() => onDocPress(item)}
              style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
            >
              <Surface
                level="surface"
                borderToken="border"
                radiusToken="lg"
                style={{ padding: s['4'] }}
              >
                <Text variant="bodyMedium" numberOfLines={1}>
                  {item.filename}
                </Text>
                <View style={{ flexDirection: 'row', gap: s['2'], marginTop: 4 }}>
                  <Text
                    variant="meta"
                    color={item.status === 'error' ? 'danger' : 'fgSubtle'}
                  >
                    {STATUS_LABEL[item.status ?? 'pending']}
                  </Text>
                  <Text variant="meta" color="fgSubtle">
                    ·
                  </Text>
                  <Text variant="meta" color="fgSubtle">
                    {new Date(item.created_at ?? Date.now()).toLocaleDateString()}
                  </Text>
                </View>
                {item.status === 'error' && item.error ? (
                  <Text variant="micro" color="fgMuted" numberOfLines={2} style={{ marginTop: 4 }}>
                    {item.error}
                  </Text>
                ) : null}
              </Surface>
            </Pressable>
          )}
          removeClippedSubviews
          windowSize={9}
        />
      )}
    </SafeAreaView>
  );
}
