/*
This file is part of the Notesnook project (https://notesnook.com/)

Copyright (C) 2023 Streetwriters (Private) Limited

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/

import React, {
  forwardRef,
  useCallback,
  RefObject,
  useEffect,
  useImperativeHandle,
  useRef,
  useState
} from "react";
import { BackHandler, Keyboard, Platform, ViewProps } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  SharedValue,
  SnappySpringConfig,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  WithSpringConfig,
  withTiming
} from "react-native-reanimated";
import { eSendEvent } from "../../services/event-manager";
import { useSettingStore } from "../../stores/use-setting-store";
import { eClearEditor } from "../../utils/events";
import { useSideBarDraggingStore } from "../side-menu/dragging-store";
import { rootNavigatorRef } from "../../utils/global-refs";

interface TabProps extends ViewProps {
  dimensions: { width: number; height: number };
  widths: { sidebar: number; list: number; editor: number };
  onChangeTab: (data: { i: number; from: number }) => void;
  assistant: (active: boolean, close: () => void) => React.ReactNode;
  assistantWidth: number;
  onScroll: (offset: number) => void;
  enabled: boolean;
  onDrawerStateChange: (state: boolean) => void;
  initialPage?: FluidTabPage;
}

export type FluidTabPage = "home" | "editor";

export interface TabsRef {
  goToPage: (page: FluidTabPage, animated?: boolean) => void;
  goToIndex: (index: number, animated?: boolean) => 0 | undefined;
  unlock: () => boolean;
  lock: () => boolean;
  openDrawer: (animated?: boolean) => void;
  closeDrawer: (animated?: boolean) => void;
  page: () => FluidTabPage;
  setScrollEnabled: () => true;
  isDrawerOpen: () => boolean;
  node: RefObject<Animated.View | null>;
  tabChangedFromSwipeAction: SharedValue<boolean>;
  setHasEditorSelection: (active: boolean) => void;
}

export const FluidPanels = forwardRef<TabsRef, TabProps>(function FluidTabs(
  {
    children,
    dimensions,
    widths,
    onChangeTab,
    assistant,
    assistantWidth,
    onScroll,
    enabled,
    onDrawerStateChange,
    initialPage
  }: TabProps,
  ref
) {
  const deviceMode = useSettingStore((state) => state.deviceMode);
  const fullscreen = useSettingStore((state) => state.fullscreen);
  const isTablet = deviceMode === "tablet";
  const tabletAssistantOffset = useSharedValue(0);
  const editorStartPosition = widths.sidebar + widths.list;
  const translateX = useSharedValue(
    initialPage === "editor" ? editorStartPosition : widths ? widths.sidebar : 0
  );
  const startX = useSharedValue(0);
  const currentTab = useSharedValue(
    initialPage === "editor" && deviceMode !== "tablet" ? 2 : 1
  );
  const previousTab = useSharedValue(1);
  const assistantGesture = useSharedValue(false);
  const showAssistant = useSharedValue(false);
  const [assistantActive, setAssistantActive] = useState(false);
  const isDrawerOpen = useSharedValue(false);
  const gestureStartValue = useSharedValue({
    x: 0,
    y: 0
  });
  const locked = useSharedValue(false);
  const forcedLock = useSharedValue(false);
  const [disabled, setDisabled] = useState(false);
  const node = useRef<Animated.View>(null);
  const containerWidth = widths
    ? widths.sidebar + widths.list + widths.editor
    : dimensions.width;
  const drawerPosition = 0;
  const homePosition = widths.sidebar;
  const editorPosition = widths.sidebar + widths.list;
  const isSmallTab = deviceMode === "smallTablet";
  const isLoaded = useRef(false);
  const prevWidths = useRef(widths);
  const isIPhone = Platform.OS === "ios";
  const tabChangedFromSwipeAction = useSharedValue(false);
  const hasEditorSelection = useSharedValue(false);

  useEffect(() => {
    if (deviceMode === "tablet" || fullscreen) {
      translateX.value = 0;
    } else {
      if (prevWidths.current?.sidebar !== widths.sidebar) {
        translateX.value = widths.sidebar;
        if (translateX.value === editorPosition) {
          onChangeTab?.({ i: 2, from: 1 });
        }
      }
    }
    isLoaded.current = true;
    prevWidths.current = widths;
  }, [deviceMode, widths, fullscreen, translateX, editorPosition, onChangeTab]);

  const closeAssistant = useCallback(() => {
    Keyboard.dismiss();
    currentTab.value = 1;
    if (isTablet) {
      tabletAssistantOffset.value = withSpring(0, SnappySpringConfig, (finished) => {
        if (finished) showAssistant.value = false;
      });
      return;
    }
    translateX.value = withSpring(
      homePosition,
      SnappySpringConfig,
      (finished) => {
        if (finished) showAssistant.value = false;
      }
    );
  }, [currentTab, homePosition, isTablet, showAssistant, tabletAssistantOffset, translateX]);

  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (currentTab.value === 3 || (isDrawerOpen.value && !forcedLock.value)) {
        const routeNames = rootNavigatorRef.current?.getState().routes;
        if (routeNames) {
          const currentRoute = routeNames[routeNames.length - 1].name;
          if (currentRoute !== "FluidPanelsView") return false;
        }

        if (currentTab.value === 3) {
          closeAssistant();
          return true;
        }
        translateX.value = withTiming(homePosition);
        onDrawerStateChange(false);
        isDrawerOpen.value = false;
        return true;
      }
      return false;
    });
    return () => {
      sub && sub.remove();
    };
  }, [
    closeAssistant,
    currentTab,
    forcedLock,
    homePosition,
    isDrawerOpen,
    onDrawerStateChange,
    translateX
  ]);

  useImperativeHandle(
    ref,
    (): TabsRef => ({
      goToPage: (page: FluidTabPage, animated = true) => {
        showAssistant.value = false;
        if (currentTab.value === 3) currentTab.value = 1;
        if (deviceMode === "tablet") {
          tabletAssistantOffset.value = 0;
          translateX.value = animated ? withTiming(0) : 0;
          return;
        }
        if (page === "home") {
          onDrawerStateChange(false);
          translateX.value = !animated
            ? homePosition
            : withTiming(homePosition);
          currentTab.value = 1;
        } else if (page === "editor") {
          onDrawerStateChange(false);
          translateX.value = !animated
            ? editorPosition
            : withTiming(editorPosition);
          currentTab.value = 2;
        }
        tabChangedFromSwipeAction.value = false;
      },
      goToIndex: (index: number, animated = true) => {
        showAssistant.value = false;
        if (currentTab.value === 3) currentTab.value = 1;
        if (deviceMode === "tablet") {
          tabletAssistantOffset.value = 0;
          translateX.value = animated ? withTiming(0) : 0;
          return;
        }
        if (index === 0) {
          onDrawerStateChange(true);
          return (translateX.value = animated ? withSpring(0) : 0);
        }
        if (index === 1) {
          translateX.value = animated ? withTiming(homePosition) : homePosition;
          currentTab.value = 1;
        } else if (index === 2) {
          translateX.value = animated
            ? withTiming(editorPosition)
            : editorPosition;
          currentTab.value = 2;
        }
        tabChangedFromSwipeAction.value = false;
      },
      unlock: () => {
        forcedLock.value = false;
        return false;
      },
      lock: () => {
        forcedLock.value = true;
        return true;
      },
      isDrawerOpen: () => isDrawerOpen.value,
      openDrawer: (animated = true) => {
        if (deviceMode === "tablet") {
          translateX.value = animated ? withTiming(0) : 0;
          return;
        }
        translateX.value = animated
          ? withSpring(drawerPosition, {
              mass: 0.5
            })
          : drawerPosition;
        isDrawerOpen.value = true;
        onDrawerStateChange(true);
      },
      closeDrawer: (animated = true) => {
        if (forcedLock.value) return;
        if (deviceMode === "tablet") {
          translateX.value = animated ? withTiming(0) : 0;
          return;
        }
        translateX.value = animated ? withTiming(homePosition) : homePosition;
        useSideBarDraggingStore.setState({
          dragging: false
        });
        onDrawerStateChange(false);
        isDrawerOpen.value = false;
      },
      page: () => (currentTab.value === 2 ? "editor" : "home"),
      setScrollEnabled: () => true,
      node: node,
      tabChangedFromSwipeAction: tabChangedFromSwipeAction,
      setHasEditorSelection: (active: boolean) => {
        hasEditorSelection.value = active;
      }
    }),
    [
      currentTab,
      deviceMode,
      translateX,
      onDrawerStateChange,
      homePosition,
      editorPosition,
      forcedLock,
      isDrawerOpen,
      showAssistant,
      tabChangedFromSwipeAction,
      tabletAssistantOffset,
      hasEditorSelection
    ]
  );

  useAnimatedReaction(
    () => currentTab.value,
    (result) => {
      runOnJS(setAssistantActive)(result === 3);
      if (setDisabled) {
        if (result === 2) {
          runOnJS(setDisabled)(!isIPhone);
        } else {
          runOnJS(setDisabled)(false);
        }
      }

      if (onChangeTab) {
        runOnJS(onChangeTab)({ i: result, from: previousTab.value });
        previousTab.value = result;
      }
    },
    []
  );

  useAnimatedReaction(
    () => translateX.value,
    (value) => {
      runOnJS(onScroll)(value);
    },
    []
  );

  const clearEditor = () => {
    setTimeout(() => {
      eSendEvent(eClearEditor);
    }, 300);
  };

  const gesture = Gesture.Pan()
    .maxPointers(1)
    .enabled(enabled && !disabled)
    .onTouchesDown((event, manager) => {
      if (!isTablet && currentTab.value === 2) {
        if (Platform.OS !== "ios") {
          manager.fail();
          return;
        }
        const touch = event.changedTouches[0] || event.allTouches[0];
        if (!touch || hasEditorSelection.value || touch.absoluteX > 14) {
          manager.fail();
          return;
        }
        return;
      }
      if (!isTablet || currentTab.value === 3) return;
      const x = event.changedTouches[0]?.absoluteX;
      if (x === undefined || x < homePosition || x >= editorPosition) manager.fail();
    })
    .activeOffsetX([-12, 12])
    .failOffsetY([-10, 10])
    .onBegin((event) => {
      locked.value = false;
      assistantGesture.value = false;
      gestureStartValue.value = {
        x: event.absoluteX,
        y: event.absoluteY
      };
    })
    .onStart((event) => {
      let vx = event.velocityX;
      let vy = event.velocityY;

      if (vx < 0) vx = vx * -1;
      if (vy < 0) vy = vy * -1;
      // if vy is greater than vx, user is swiping vertically. lock swiping.
      if (vy > vx) locked.value = true;
      // if dividend of vx/vy is less than 4, user is swiping diagonally. lock swiping
      if (vx / vy < 1.5) locked.value = true;
      startX.value = translateX.value;
    })
    .onChange((event) => {
      if (locked.value || forcedLock.value) return;
      if (isTablet) {
        const x = gestureStartValue.value.x;
        if (currentTab.value !== 3 && (x < homePosition || x >= editorPosition)) return;
        const progress = tabletAssistantOffset.value - event.changeX;
        if (progress <= 0 && !assistantGesture.value) return;
        assistantGesture.value = true;
        showAssistant.value = true;
        tabletAssistantOffset.value = Math.min(assistantWidth, Math.max(0, progress));
        return;
      }
      const value = translateX.value - event.changeX;
      if (
        currentTab.value === 3 ||
        assistantGesture.value ||
        (currentTab.value === 1 &&
          (!isSmallTab || gestureStartValue.value.x < widths.list) &&
          !isDrawerOpen.value &&
          startX.value >= homePosition - 1 &&
          value > homePosition)
      ) {
        assistantGesture.value = true;
        showAssistant.value = true;
        translateX.value = Math.min(
          editorPosition,
          Math.max(homePosition, value)
        );
        return;
      }
      showAssistant.value = false;
      if (
        value < 0 ||
        (currentTab.value === 2 && Platform.OS === "android") ||
        (currentTab.value === 2 &&
          (gestureStartValue.value.x > 14 || hasEditorSelection.value) &&
          Platform.OS === "ios") ||
        (value >= homePosition && isSmallTab) ||
        value > editorPosition
      )
        return;
      translateX.value = value;
    })
    .onEnd((event) => {
      if (locked.value || forcedLock.value) return;
      if (isTablet) {
        if (!assistantGesture.value) return;
        const projected = tabletAssistantOffset.value - event.velocityX / 40;
        if (projected > (currentTab.value === 3 ? assistantWidth - 100 : 150)) {
          currentTab.value = 3;
          tabletAssistantOffset.value = withSpring(assistantWidth, SnappySpringConfig);
        } else {
          runOnJS(closeAssistant)();
        }
        return;
      }
      if (
        currentTab.value === 2 &&
        (Platform.OS !== "ios" ||
          gestureStartValue.value.x > 14 ||
          hasEditorSelection.value)
      )
        return;
      if (assistantGesture.value) {
        const projected = translateX.value - event.velocityX / 40;
        const remainOpen =
          currentTab.value === 3
            ? projected > editorPosition - 100
            : projected > homePosition + 150;
        if (remainOpen) {
          currentTab.value = 3;
          isDrawerOpen.value = false;
          runOnJS(onDrawerStateChange)(false);
          translateX.value = withSpring(editorPosition, SnappySpringConfig);
        } else {
          runOnJS(closeAssistant)();
        }
        return;
      }
      if (currentTab.value === 3) return;
      const velocityX =
        event.velocityX < 0 ? event.velocityX * -1 : event.velocityX;
      const isSwipeLeft = startX.value > translateX.value;
      const finalValue = isSwipeLeft
        ? translateX.value - velocityX / 40.0
        : translateX.value + velocityX / 40.0;
      const velocity = velocityX / 5000;
      const animationConfig: WithSpringConfig = {
        velocity: velocity,
        ...SnappySpringConfig
      };

      if (finalValue < homePosition) {
        if (isSwipeLeft && finalValue < homePosition - 100) {
          translateX.value = withSpring(0, animationConfig);
          isDrawerOpen.value = true;
          currentTab.value = 1;
          runOnJS(onDrawerStateChange)(true);
          tabChangedFromSwipeAction.value = true;
          return;
        } else if (!isSwipeLeft && finalValue > 100) {
          translateX.value = withSpring(homePosition, animationConfig);
          isDrawerOpen.value = false;
          currentTab.value = 1;
          runOnJS(onDrawerStateChange)(false);
          tabChangedFromSwipeAction.value = true;
          return;
        } else if (!isSwipeLeft && finalValue < 100) {
          translateX.value = withSpring(0, animationConfig);
          isDrawerOpen.value = true;
          currentTab.value = 1;
          tabChangedFromSwipeAction.value = true;
          return;
        }
      }

      if (finalValue > homePosition && currentTab.value === 1) {
        const sizeOfEditorInView = finalValue - homePosition;
        if (!isSwipeLeft && sizeOfEditorInView > 150) {
          translateX.value = withSpring(editorPosition, animationConfig);
          currentTab.value = 2;
          isDrawerOpen.value = false;

          tabChangedFromSwipeAction.value = true;
          return;
        }
      }

      if (currentTab.value === 2) {
        if (finalValue < editorPosition - 100 && isSwipeLeft) {
          translateX.value = withSpring(homePosition, animationConfig);
          currentTab.value = 1;
          isDrawerOpen.value = false;
          runOnJS(clearEditor)();
        } else {
          translateX.value = withSpring(editorPosition, animationConfig);
          currentTab.value = 2;
        }

        tabChangedFromSwipeAction.value = true;
        return;
      }

      runOnJS(onDrawerStateChange)(false);
      translateX.value = withSpring(homePosition, animationConfig);
      currentTab.value = 1;
      isDrawerOpen.value = false;
      startX.value = 0;
    })
    .onFinalize((_event, success) => {
      if (success || !assistantGesture.value) return;
      if (currentTab.value === 3 && isTablet) {
        tabletAssistantOffset.value = withSpring(assistantWidth, SnappySpringConfig);
      } else if (currentTab.value === 3) {
        translateX.value = withSpring(editorPosition, SnappySpringConfig);
      } else {
        runOnJS(closeAssistant)();
      }
    });

  const animatedStyles = useAnimatedStyle(() => {
    return {
      transform: [
        {
          translateX: translateX.value * -1
        }
      ]
    };
  }, []);

  const assistantStyle = useAnimatedStyle(() => ({
    opacity: showAssistant.value ? 1 : 0,
    transform: [{ translateX: isTablet ? assistantWidth - tabletAssistantOffset.value : 0 }]
  }));

  return (
    <GestureDetector gesture={gesture}>
      <Animated.View
        ref={node}
        removeClippedSubviews={false}
        collapsable={false}
        style={[
          {
            flex: 1,
            width: containerWidth,
            flexDirection: "row"
          },
          animatedStyles
        ]}
      >
        {children}
        {enabled && (
          <Animated.View
            importantForAccessibility={
              assistantActive ? "auto" : "no-hide-descendants"
            }
            accessibilityElementsHidden={!assistantActive}
            pointerEvents={assistantActive ? "auto" : "none"}
            style={[
              {
                position: "absolute",
                left: isTablet ? 0 : editorPosition,
                top: 0,
                bottom: 0,
                width: assistantWidth,
                zIndex: 2
              },
              assistantStyle
            ]}
          >
            {assistant(assistantActive, closeAssistant)}
          </Animated.View>
        )}
      </Animated.View>
    </GestureDetector>
  );
});
