import { useThemeColors } from "@notesnook/theme";
import { useFocusEffect } from "@react-navigation/native";
import React, { useCallback, useRef } from "react";
import { BackHandler, Platform, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import WebView, { WebViewMessageEvent } from "react-native-webview";
import { db } from "../common/database";
import { Button } from "../components/ui/button";
import Navigation from "../services/navigation";
import { useSettingStore } from "../stores/use-setting-store";
import { useUserStore } from "../stores/use-user-store";

const productionOrigin = "https://lume.objchen.cn";
const trialOrigin = "https://chenmacbookpro.local:17840";
const editorPath = "/family-notes/index.html";

export function familyNotesPage(serverUrls?: {
  AUTH_HOST?: string;
  API_HOST?: string;
}) {
  if (
    serverUrls?.AUTH_HOST === `${productionOrigin}/_auth` &&
    serverUrls.API_HOST === `${productionOrigin}/_sync`
  )
    return `${productionOrigin}${editorPath}`;
  if (
    serverUrls?.AUTH_HOST === "https://chenmacbookpro.local:17841" &&
    serverUrls.API_HOST === "https://chenmacbookpro.local:17842"
  )
    return `${trialOrigin}${editorPath}`;
}

export default function FamilyNotes() {
  const { colors } = useThemeColors();
  const webview = useRef<WebView>(null);
  const refreshing = useRef(false);
  const editorReady = useRef(false);
  const subject = useUserStore((store) => store.user?.id);
  const page = familyNotesPage(
    useSettingStore((store) => store.settings.serverUrls)
  );

  const familyOrigin = page?.slice(0, -editorPath.length);

  const requestClose = useCallback(() => {
    if (!page || !editorReady.current || !webview.current) {
      Navigation.goBack();
      return;
    }
    webview.current.injectJavaScript(
      `if (location.href === ${JSON.stringify(page)}) window.dispatchEvent(new MessageEvent("message", {data: {type: "family-request-close"}, origin: location.origin})); true;`
    );
  }, [page]);

  useFocusEffect(
    useCallback(() => {
      const listener = BackHandler.addEventListener("hardwareBackPress", () => {
        requestClose();
        return true;
      });
      return () => listener.remove();
    }, [requestClose])
  );

  async function onMessage(event: WebViewMessageEvent) {
    const sender = event.nativeEvent.url;
    if (
      !page ||
      !subject ||
      (sender !== page && !(Platform.OS === "android" && sender === familyOrigin))
    )
      return;
    let type: string;
    try {
      type = JSON.parse(event.nativeEvent.data)?.type;
    } catch {
      return;
    }
    if (type === "family-close") {
      Navigation.goBack();
      return;
    }
    if (type !== "family-ready" && type !== "family-refresh") return;
    if (type === "family-ready") editorReady.current = true;
    if (refreshing.current) return;
    refreshing.current = true;
    try {
      const token = await db.tokenManager.getAccessToken(
        ["notesnook.sync"],
        type === "family-refresh"
      );
      if (
        useUserStore.getState().user?.id !== subject ||
        familyNotesPage(useSettingStore.getState().settings.serverUrls) !== page
      )
        return;
      const session = JSON.stringify({
        type: "family-session",
        token,
        subject
      });
      webview.current?.injectJavaScript(
        `if (location.href === ${JSON.stringify(page)}) window.dispatchEvent(new MessageEvent("message", {data: ${session}, origin: location.origin})); true;`
      );
    } finally {
      refreshing.current = false;
    }
  }

  return (
    <SafeAreaView
      style={{ flex: 1, backgroundColor: colors.primary.background }}
    >
      <View style={{ alignItems: "flex-start", paddingHorizontal: 12 }}>
        <Button
          title="返回笔记"
          type="secondary"
          onPress={requestClose}
        />
      </View>
      {page && subject && familyOrigin ? (
        <WebView
          key={`${subject}:${page}`}
          ref={webview}
          source={{ uri: page }}
          originWhitelist={[familyOrigin]}
          mixedContentMode="never"
          setSupportMultipleWindows={false}
          onShouldStartLoadWithRequest={({ url }) => url === page}
          onLoadStart={() => {
            editorReady.current = false;
          }}
          onMessage={onMessage}
        />
      ) : (
        <Text style={{ padding: 16, color: colors.primary.paragraph }}>
          请先登录家庭自部署账号。
        </Text>
      )}
    </SafeAreaView>
  );
}
