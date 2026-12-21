import React from "react";
import { Platform, Pressable, View, Text } from "react-native";
import Svg, { Path } from "react-native-svg";
import { themedStyles } from "./Theme";

const useStyles = themedStyles((c) => ({
  bubble: {
    alignSelf: "flex-end",
    maxWidth: "100%",
    minWidth: 0,
    flexShrink: 1,
    borderRadius: 16,
    borderTopRightRadius: 2,
    paddingVertical: 16,
    paddingHorizontal: 16,
    backgroundColor: c.bubble,
  },
  message: {
    fontSize: 15,
    lineHeight: 21,
    color: c.ink,
    overflowWrap: "anywhere",
  },
}));
export function UserBubble({ children }: React.PropsWithChildren) {
  const s = useStyles();
  return <View style={s.bubble}>{children}</View>;
}
export function PromptText({ children }: React.PropsWithChildren) {
  const s = useStyles();
  return (
    <Text selectable style={s.message}>
      {children}
    </Text>
  );
}
export function SubmitAction({
  disabled,
  onPress,
  label,
  children,
}: {
  disabled: boolean;
  onPress: () => void;
  label: string;
  children?: React.ReactNode;
}) {
  return (
    <View
      style={{
        minWidth: 44,
        height: 44,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Pressable
        accessibilityLabel={label}
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={onPress}
        style={({ pressed }) => ({
          minWidth: children || Platform.OS !== "web" ? 44 : 36,
          height: children || Platform.OS !== "web" ? 44 : 36,
          alignItems: "center",
          justifyContent: "center",
          opacity: disabled ? 0.5 : pressed ? 0.7 : 1,
        })}
      >
        <View
          style={{
            height: 36,
            minWidth: 36,
            paddingHorizontal: children ? 10 : 0,
            borderRadius: 9999,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: "#20744A",
          }}
        >
          {children ?? (
            <Svg
              width={20}
              height={20}
              viewBox="0 0 24 24"
              fill="none"
              stroke="#fff"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.75}
            >
              <Path d="M5 12 12 5 19 12" />
              <Path d="M12 19V5" />
            </Svg>
          )}
        </View>
      </Pressable>
    </View>
  );
}
