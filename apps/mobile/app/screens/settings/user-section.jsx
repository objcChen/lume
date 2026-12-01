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

import { useProfilePicture } from "@notesnook/common";
import { strings } from "@notesnook/intl";
import { useThemeColors } from "@notesnook/theme";
import { useNetInfo } from "@react-native-community/netinfo";
import React from "react";
import { Image, Platform, TouchableOpacity, View } from "react-native";
import ImagePicker from "react-native-image-crop-picker";
import Icon from "react-native-vector-icons/MaterialCommunityIcons";
import { db } from "../../common/database";
import { presentDialog } from "../../components/dialog/functions";
import {
  createFormRef,
  validators
} from "../../components/ui/input/form-input";
import AppIcon from "../../components/ui/AppIcon";
import { TimeSince } from "../../components/ui/time-since";
import Paragraph from "../../components/ui/typography/paragraph";
import { ToastManager } from "../../services/event-manager";
import { useThemeStore } from "../../stores/use-theme-store";
import { SyncStatus, useUserStore } from "../../stores/use-user-store";
import { AppFontSize } from "../../utils/size";
import { DefaultAppStyles } from "../../utils/styles";
import { SectionItem } from "./section-item";

const ProfilePicPlaceholder = (props) => {
  const { colors } = useThemeColors();
  return (
    <TouchableOpacity
      style={{
        alignItems: "center"
      }}
      activeOpacity={0.9}
      onPress={props?.onChangePicture}
    >
      <View
        style={{
          backgroundColor: colors.primary.shade,
          borderRadius: 100,
          width: 80,
          height: 80,
          alignItems: "center",
          justifyContent: "center"
        }}
      >
        <Icon size={35} color={colors.primary.accent} name="account-outline" />
      </View>
    </TouchableOpacity>
  );
};

const onChangePicture = () => {
  useUserStore.setState({
    disableAppLockRequests: true
  });
  const theme =
    useThemeStore.getState().colorScheme === "dark"
      ? useThemeStore.getState().darkTheme
      : useThemeStore.getState().lightTheme;

  ImagePicker.openPicker({
    compressImageMaxWidth: 256,
    compressImageMaxHeight: 256,
    compressImageQuality: 0.8,
    avoidEmptySpaceAroundImage: true,
    cropping: true,
    cropperCircleOverlay: true,
    mediaType: "photo",
    forceJpg: true,
    includeBase64: true,
    writeTempFile: false,
    cropperToolbarColor: theme.scopes.base.primary.background,
    cropperToolbarTitle: strings.editProfilePicture(),
    cropperActiveWidgetColor: theme.scopes.base.primary.accent,
    cropperToolbarWidgetColor: theme.scopes.base.primary.icon
  })
    .then(async (image) => {
      if (!image.data) return;
      await db.settings.setProfile({
        profilePicture: "data:image/jpeg;base64," + image.data
      });
      useUserStore.setState({
        profile: db.settings.getProfile()
      });
    })
    .catch((error) => {
      if (error.code !== "E_PICKER_CANCELLED") ToastManager.error(error);
    })
    .finally(() => {
      setTimeout(() => {
        useUserStore.setState({
          disableAppLockRequests: false
        });
      }, 1000);
    });
};

const SettingsUserSection = ({ item }) => {
  const { colors } = useThemeColors();
  const [user] = useUserStore((state) => [state.user]);
  const lastSynced = useUserStore((state) => state.lastSynced);
  const lastSyncStatus = useUserStore((state) => state.lastSyncStatus);
  const { isInternetReachable } = useNetInfo();
  const isOffline = !isInternetReachable;
  const userProfile = useUserStore((state) => state.profile);
  const pictureURI = useProfilePicture(userProfile);
  return (
    <>
      {user ? (
        <>
          <View
            style={{
              paddingHorizontal: DefaultAppStyles.GAP,
              paddingTop: 25
            }}
          >
            <View
              style={{
                flexDirection: "row",
                width: "100%"
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  width: "100%",
                  gap: DefaultAppStyles.GAP,
                  alignItems: "center"
                }}
              >
                <View
                  style={{
                    borderRadius: 100,
                    alignSelf: "flex-start"
                  }}
                >
                  {pictureURI ? (
                    <TouchableOpacity
                      onPress={onChangePicture}
                      activeOpacity={1}
                    >
                      <Image
                        source={{
                          uri: pictureURI
                        }}
                        style={{
                          width: 80,
                          height: 80,
                          borderRadius: 80
                        }}
                      />
                    </TouchableOpacity>
                  ) : (
                    <ProfilePicPlaceholder onChangePicture={onChangePicture} />
                  )}
                </View>

                <View>
                  <Paragraph
                    onPress={() => {
                      presentDialog({
                        title: strings.setFullName(),
                        paragraph: strings.setFullNameDesc(),
                        positiveText: strings.save(),
                        form: {
                          formRef: createFormRef({
                            fullName: userProfile?.fullName || ""
                          }),
                          items: [
                            {
                              name: "fullName",
                              placeholder: strings.enterFullName(),
                              defaultValue: userProfile?.fullName,
                              validators: [
                                validators.required(strings.nameIsRequired())
                              ]
                            }
                          ],
                          onFormSubmit: async (form) => {
                            try {
                              await db.settings.setProfile({
                                fullName: form.getValue("fullName")
                              });
                              useUserStore.setState({
                                profile: db.settings.getProfile()
                              });
                              return true;
                            } catch (e) {
                              form.setError("fullName", e.message);
                              return false;
                            }
                          }
                        }
                      });
                    }}
                    color={colors.primary.heading}
                    size={AppFontSize.md}
                  >
                    {userProfile?.fullName
                      ? userProfile.fullName + " "
                      : strings.setYourName() + " "}
                    <AppIcon name="pencil" size={AppFontSize.md} />
                  </Paragraph>

                  <Paragraph
                    color={colors.primary.heading}
                    size={AppFontSize.xs}
                  >
                    {user?.email}
                  </Paragraph>

                  <Paragraph
                    style={{
                      flexWrap: "wrap"
                    }}
                    size={AppFontSize.xs}
                    color={colors.secondary.heading}
                  >
                    {!user ? (
                      strings.notLoggedIn()
                    ) : lastSynced && lastSynced !== "Never" ? (
                      <>
                        {lastSyncStatus === SyncStatus.Failed
                          ? strings.syncFailed()
                          : strings.synced()}{" "}
                        <TimeSince
                          style={{
                            fontSize: AppFontSize.xs,
                            color: colors.secondary.paragraph
                          }}
                          time={lastSynced}
                        />{" "}
                        ago
                        {isOffline ? ` (${strings.offline()})` : ""}
                      </>
                    ) : (
                      strings.never()
                    )}
                  </Paragraph>
                </View>
              </View>
            </View>
          </View>

          {item.sections.map((item) => (
            <SectionItem key={item.name} item={item} />
          ))}
        </>
      ) : null}
    </>
  );
};

export default SettingsUserSection;
