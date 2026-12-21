export default {
  expo: {
    name: "Native Science",
    slug: "nexus-mobile",
    scheme: "nexus-mobile",
    version: "0.1.0",
    orientation: "default",
    userInterfaceStyle: "light",
    ios: { bundleIdentifier: "com.nexus.agent.mobile", supportsTablet: true },
    android: {
      package: "com.nexus.agent.mobile",
      softwareKeyboardLayoutMode: "resize",
    },
    plugins: [
      "expo-secure-store",
      "expo-web-browser",
      [
        "expo-speech-recognition",
        {
          microphonePermission: "允许 Native Science 在你启动听写后使用麦克风，将语音转成草稿。",
          speechRecognitionPermission: "允许 Native Science 使用系统语音识别将听写转换为文字。",
        },
      ],
    ],
    extra: {
      controlOrigin: process.env.EXPO_PUBLIC_CONTROL_ORIGIN ?? "",
      ...(process.env.EAS_PROJECT_ID
        ? { eas: { projectId: process.env.EAS_PROJECT_ID } }
        : {}),
    },
  },
};
