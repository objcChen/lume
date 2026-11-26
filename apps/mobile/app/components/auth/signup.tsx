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

import { strings } from "@notesnook/intl";
import { usesLumeAccounts, validLumeUsername } from "@notesnook/core";
import { useThemeColors } from "@notesnook/theme";
import { RouteProp, useRoute } from "@react-navigation/native";
import React, { useRef, useState } from "react";
import {
  TextInput,
  TouchableOpacity,
  View,
  useWindowDimensions
} from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-aware-scroll-view";
import { db } from "../../common/database";
import { DDS } from "../../services/device-detection";
import { eSendEvent } from "../../services/event-manager";
import { clearMessage, setEmailVerifyMessage } from "../../services/message";
import Navigation from "../../services/navigation";
import { useSettingStore } from "../../stores/use-setting-store";
import { useUserStore } from "../../stores/use-user-store";
import { eUserLoggedIn } from "../../utils/events";
import { openLinkInBrowser } from "../../utils/functions";
import { AppFontSize } from "../../utils/size";
import { DefaultAppStyles } from "../../utils/styles";
import { Loading } from "../loading";
import { Button } from "../ui/button";
import FormInput, { createFormRef, validators } from "../ui/input/form-input";
import Heading from "../ui/typography/heading";
import Paragraph from "../ui/typography/paragraph";
import { hideAuth } from "./common";
import { AuthHeader } from "./header";
import { SignupContext } from "./signup-context";
import { RouteParams } from "../../stores/use-navigation-store";
import SettingsService from "../../services/settings";
import AppIcon from "../ui/AppIcon";

const SignupSteps = {
  signup: 0,
  selectPlan: 1,
  createAccount: 2
};

export const Signup = ({
  changeMode,
  welcome
}: {
  changeMode: (mode: number) => void;
  welcome: boolean;
}) => {
  const [currentStep, setCurrentStep] = useState(SignupSteps.signup);
  const lume = useSettingStore((state) =>
    usesLumeAccounts(state.settings.serverUrls?.API_HOST)
  );
  const { colors } = useThemeColors();
  const formRef = useRef(
    createFormRef({
      email: "",
      password: "",
      confirmPassword: "",
      inviteCode: ""
    })
  );
  const emailInputRef = useRef<TextInput>(null);
  const passwordInputRef = useRef<TextInput>(null);
  const confirmPasswordInputRef = useRef<TextInput>(null);
  const [errorMessage, setErrorMessage] = useState<string>();
  const [loading, setLoading] = useState(false);
  const setUser = useUserStore((state) => state.setUser);
  const setLastSynced = useUserStore((state) => state.setLastSynced);
  const { width, height } = useWindowDimensions();
  const isTablet = width > 600;
  const route = useRoute<RouteProp<RouteParams, "Auth">>();

  const signup = async () => {
    setErrorMessage(undefined);
    if (!formRef.current.validate()) return;
    if (loading) return;

    const values = formRef.current.getValues();

    setLoading(true);
    try {
      setCurrentStep(SignupSteps.createAccount);
      await db.user.signup(values.email, values.password, values.inviteCode);
      const user = await db.user.getUser();
      setUser(user);
      setLastSynced(await db.lastSynced());
      clearMessage();
      if (user && !user.isEmailConfirmed) setEmailVerifyMessage();
      if (!SettingsService.getProperty("serverUrls")) {
        Navigation.navigate("PayWall", {
          canGoBack: false,
          state: route.params.state,
          context: "signup"
        });
      } else {
        SettingsService.set({
          sessionExpired: false,
          userEmailConfirmed: user?.isEmailConfirmed
        });
        eSendEvent(eUserLoggedIn, true);
        hideAuth(route.params?.context);
      }
      return true;
    } catch (e) {
      setCurrentStep(SignupSteps.signup);
      setLoading(false);
      if (
        (e as Error).message === "Unable to create an account on this email."
      ) {
        formRef.current.setError("email", (e as Error).message);
      } else {
        setErrorMessage((e as Error).message);
      }

      return false;
    }
  };

  return (
    <SignupContext.Provider
      value={{
        signup: signup
      }}
    >
      {currentStep === SignupSteps.signup ? (
        <>
          <AuthHeader welcome={welcome} />
          <KeyboardAwareScrollView
            style={{
              width: "100%"
            }}
            contentContainerStyle={{
              minHeight: "90%"
            }}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
          >
            <View
              style={{
                borderRadius: DDS.isTab ? 5 : 0,
                backgroundColor: colors.primary.background,
                zIndex: 10,
                width: "100%",
                alignSelf: "center",
                height: "100%"
              }}
            >
              <View
                style={{
                  justifyContent: "flex-end",
                  paddingHorizontal: 16,
                  marginBottom: DefaultAppStyles.GAP_VERTICAL,
                  borderBottomWidth: 0.8,
                  borderBottomColor: colors.primary.border,
                  alignSelf: isTablet ? "center" : undefined,
                  borderWidth: isTablet ? 1 : undefined,
                  borderColor: isTablet ? colors.primary.border : undefined,
                  borderRadius: isTablet ? 20 : undefined,
                  marginTop: isTablet ? 50 : undefined,
                  width: !isTablet ? undefined : "50%",
                  minHeight: height * 0.25
                }}
              >
                <View
                  style={{
                    flexDirection: "row"
                  }}
                >
                  <View
                    style={{
                      width: 100,
                      height: 5,
                      backgroundColor: colors.primary.accent,
                      borderRadius: 2,
                      marginRight: 7
                    }}
                  />

                  <View
                    style={{
                      width: 20,
                      height: 5,
                      backgroundColor: colors.secondary.background,
                      borderRadius: 2
                    }}
                  />
                </View>
                <Heading
                  extraBold
                  style={{
                    marginBottom: 25,
                    marginTop: 10
                  }}
                  size={AppFontSize.xxl}
                >
                  {strings.createAccount()}
                </Heading>
              </View>

              <View
                style={{
                  width: DDS.isTab ? "50%" : "100%",
                  paddingHorizontal: DDS.isTab ? 0 : 16,
                  backgroundColor: colors.primary.background,
                  flexGrow: 1,
                  alignSelf: "center"
                }}
              >
                <FormInput
                  name="email"
                  formRef={formRef}
                  fwdRef={emailInputRef}
                  loading={loading}
                  testID="input.email"
                  returnKeyLabel="Next"
                  returnKeyType="next"
                  autoComplete={lume ? "username" : "email"}
                  keyboardType={lume ? "default" : "email-address"}
                  autoCorrect={false}
                  autoCapitalize="none"
                  placeholder={lume ? "用户名" : strings.email()}
                  blurOnSubmit={false}
                  validators={
                    lume
                      ? [
                          validators.required("请输入用户名。"),
                          (value) =>
                            validLumeUsername(value)
                              ? undefined
                              : "请输入 3–32 位字母、数字、下划线或连字符。"
                        ]
                      : [
                          validators.required(strings.emailRequired()),
                          validators.email(strings.enterAValidEmailAddress())
                        ]
                  }
                  onSubmitEditing={() => {
                    passwordInputRef.current?.focus();
                  }}
                />

                <FormInput
                  name="password"
                  formRef={formRef}
                  fwdRef={passwordInputRef}
                  loading={loading}
                  testID="input.password"
                  returnKeyLabel="Next"
                  returnKeyType="next"
                  secureTextEntry
                  autoComplete="password"
                  autoCapitalize="none"
                  blurOnSubmit={false}
                  autoCorrect={false}
                  placeholder={strings.password()}
                  validators={[validators.required(strings.passwordRequired())]}
                  onSubmitEditing={() => {
                    confirmPasswordInputRef.current?.focus();
                  }}
                />

                <FormInput
                  name="confirmPassword"
                  formRef={formRef}
                  fwdRef={confirmPasswordInputRef}
                  loading={loading}
                  testID="input.confirmPassword"
                  returnKeyLabel="Signup"
                  returnKeyType="done"
                  secureTextEntry
                  autoComplete="password"
                  autoCapitalize="none"
                  autoCorrect={false}
                  blurOnSubmit={false}
                  placeholder={strings.confirmPassword()}
                  marginBottom={12}
                  validators={[
                    validators.required(strings.confirmPasswordRequired()),
                    validators.matchField(
                      "password",
                      strings.passwordNotMatched()
                    )
                  ]}
                  onSubmitEditing={() => {
                    signup();
                  }}
                />

                {lume && (
                  <FormInput
                    name="inviteCode"
                    formRef={formRef}
                    loading={loading}
                    testID="input.inviteCode"
                    placeholder="邀请码"
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    validators={[validators.required("请输入邀请码。")]}
                  />
                )}

                <Button
                  title={!loading ? strings.continue() : null}
                  type="accent"
                  loading={loading}
                  onPress={() => {
                    signup();
                  }}
                  width="100%"
                />

                <TouchableOpacity
                  onPress={() => {
                    if (loading) return;
                    changeMode(0);
                  }}
                  activeOpacity={0.8}
                  style={{
                    alignSelf: "center",
                    marginTop: 12,
                    paddingVertical: 12
                  }}
                >
                  <Paragraph
                    size={AppFontSize.xs + 1}
                    color={colors.secondary.paragraph}
                  >
                    {strings.alreadyHaveAccount()}{" "}
                    <Paragraph
                      size={AppFontSize.xs + 1}
                      style={{ color: colors.primary.accent }}
                    >
                      {strings.login()}
                    </Paragraph>
                  </Paragraph>
                </TouchableOpacity>

                {errorMessage ? (
                  <Paragraph
                    numberOfLines={4}
                    onPress={() => {}}
                    color={colors.error.accent}
                    style={{
                      textAlign: "center",
                      marginTop: DefaultAppStyles.GAP_VERTICAL
                    }}
                  >
                    <AppIcon
                      color={colors.error.accent}
                      name="alert-circle-outline"
                      size={AppFontSize.sm - 1}
                    />{" "}
                    {errorMessage}
                  </Paragraph>
                ) : null}
              </View>

              <View
                style={{
                  paddingHorizontal: DefaultAppStyles.GAP,
                  width: DDS.isTab ? "50%" : "100%",
                  alignSelf: "center"
                }}
              >
                <Paragraph
                  style={{
                    marginBottom: 25,
                    textAlign: "center"
                  }}
                  size={AppFontSize.xxs}
                  color={colors.secondary.paragraph}
                >
                  {strings.signupAgreement[0]()}
                  <Paragraph
                    size={AppFontSize.xxs}
                    onPress={() => {
                      openLinkInBrowser("https://notesnook.com/tos");
                    }}
                    style={{
                      textDecorationLine: "underline"
                    }}
                    color={colors.primary.accent}
                  >
                    {" "}
                    {strings.signupAgreement[1]()}
                  </Paragraph>{" "}
                  {strings.signupAgreement[2]()}
                  <Paragraph
                    size={AppFontSize.xxs}
                    onPress={() => {
                      openLinkInBrowser("https://notesnook.com/privacy");
                    }}
                    style={{
                      textDecorationLine: "underline"
                    }}
                    color={colors.primary.accent}
                  >
                    {" "}
                    {strings.signupAgreement[3]()}
                  </Paragraph>{" "}
                  {strings.signupAgreement[4]()}
                </Paragraph>
              </View>
            </View>
          </KeyboardAwareScrollView>
        </>
      ) : (
        <>
          <Loading
            title={strings.settingUpAccount()}
            description={strings.accountAlmostReady()}
          />
        </>
      )}
    </SignupContext.Provider>
  );
};
