import { useEffect, useState } from "react";
import { View, Text, Pressable, ActivityIndicator, SafeAreaView } from "react-native";
import { WebView } from "react-native-webview";
import { supabase } from "../lib/supabase";
type Props = { date: string; onClose: () => void };
export function RouteMapScreen({ date, onClose }: Props) {
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    supabase.auth.getSession().then(({ data }) => {
      if (!active) return;
      if (data.session?.access_token) setToken(data.session.access_token);
      else setError("Please sign in again.");
    }).catch(() => { if (active) setError("Unable to load session."); });
    return () => { active = false; };
  }, []);
  const baseUrl = (process.env.EXPO_PUBLIC_APP_URL || "https://bouncepartybooking.netlify.app").trim().replace(/\/+$/, "");
  const url = `${baseUrl}/mobile/route-overview?date=${encodeURIComponent(date)}`;
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: "#fff" }}>
      <View style={{ padding: 16, flexDirection: "row", justifyContent: "space-between" }}>
        <Text style={{ fontSize: 20, fontWeight: "700" }}>Route Map</Text>
        <Pressable onPress={onClose}><Text style={{ fontSize: 18 }}>Close</Text></Pressable>
      </View>
      {error ? <Text>{error}</Text> : token ? (
        <WebView
          source={{ uri: url, headers: { Authorization: `Bearer ${token}` } }}
          style={{ flex: 1 }}
          startInLoadingState
          incognito
          onShouldStartLoadWithRequest={(request) => request.url === url}
          onError={() => setError("Unable to load route map.")}
          onHttpError={() => setError("Route map is unavailable.")}
        />
      ) : <ActivityIndicator size="large" />}
    </SafeAreaView>
  );
}
