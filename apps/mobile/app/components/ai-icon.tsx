import { lumeAiIconPath } from "@notesnook/common";
import React from "react";
import Svg, { Path } from "react-native-svg";

export function AIIcon({ color, size }: { color: string; size: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" accessible={false}>
      <Path
        fill={color}
        d={lumeAiIconPath}
      />
    </Svg>
  );
}
