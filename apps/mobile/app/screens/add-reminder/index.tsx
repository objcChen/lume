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
import { featureRestrictionMessage, showFeatureUnavailable } from "../../services/feature-restriction";
import { Note, Reminder } from "@notesnook/core";
import { i18n, strings } from "@notesnook/intl";
import { useThemeColors } from "@notesnook/theme";
import dayjs from "dayjs";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  Linking,
  BackHandler,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  TextInput,
  View
} from "react-native";
import DatePicker from "react-native-date-picker";
import DateTimePickerModal from "react-native-modal-datetime-picker";
import { SafeAreaView } from "react-native-safe-area-context";
import { db } from "../../common/database";
import { Header } from "../../components/header";
import { Button } from "../../components/ui/button";
import { ReminderTime } from "../../components/ui/reminder-time";
import Paragraph from "../../components/ui/typography/paragraph";
import { DDS } from "../../services/device-detection";
import { eSendEvent, ToastManager } from "../../services/event-manager";
import Navigation, { NavigationProps } from "../../services/navigation";
import Notifications from "../../services/notifications";
import { syncSystemCalendar } from "../../services/system-calendar";
import { reminderFormDefaults } from "../../services/note-reminders";
import SettingsService from "../../services/settings";
import { useRelationStore } from "../../stores/use-relation-store";
import { useSettingStore } from "../../stores/use-setting-store";
import { AppFontSize, defaultBorderRadius } from "../../utils/size";
import { DefaultAppStyles } from "../../utils/styles";
import {
  getFormattedDate,
  useIsFeatureAvailable,
  usePromise
} from "@notesnook/common";
import { useNavigationFocus } from "../../hooks/use-navigation-focus";
import { Pressable } from "../../components/ui/pressable";
import { TimeSince } from "../../components/ui/time-since";
import Heading from "../../components/ui/typography/heading";
import { eOnLoadNote } from "../../utils/events";
import { fluidTabsRef } from "../../utils/global-refs";
import FormInput, {
  createFormRef,
  validators
} from "../../components/ui/input/form-input";
import AppIcon from "../../components/ui/AppIcon";
import { presentDialog } from "../../components/dialog/functions";

const ReminderModes =
  Platform.OS === "ios"
    ? {
        Once: "once",
        Repeat: "repeat"
      }
    : {
        Once: "once",
        Repeat: "repeat",
        Permanent: "permanent"
      };

const RecurringModes = {
  Daily: "day",
  Week: "week",
  Month: "month",
  Year: "year"
};

const WeekDays = [0, 1, 2, 3, 4, 5, 6];
const WeekDaysMon = [1, 2, 3, 4, 5, 6, 0];
const MonthDays = new Array(31).fill(true);

export default function AddReminder(props: NavigationProps<"AddReminder">) {
  const { reminder, reference } = props.route.params ?? {};
  useNavigationFocus(props.navigation, {
    focusOnInit: true,
    onFocus: () => {
      if (!props.route.params?.reminder && !reference) {
        setTimeout(() => {
          titleRef.current?.focus();
        }, 200);
      }
      return false;
    }
  });
  const handleBackNavigation = useCallback(() => {
    const routes = props.navigation.getState()?.routes;
    if (routes && routes.length <= 1) {
      props.navigation.navigate("FluidPanelsView" as any);
      return true;
    }
    Navigation.goBack();
    return true;
  }, [props.navigation]);

  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      return handleBackNavigation();
    });
    return () => sub.remove();
  }, [handleBackNavigation]);

  const { colors, isDark } = useThemeColors();
  const weekFormat = useSettingStore((state) => state.weekFormat);
  const [reminderMode, setReminderMode] = useState<Reminder["mode"]>(
    reminder?.mode || "once"
  );
  const [recurringMode, setRecurringMode] = useState<Reminder["recurringMode"]>(
    reminder?.recurringMode || "week"
  );
  const [selectedDays, setSelectedDays] = useState<number[]>(
    reminder?.selectedDays || []
  );
  const [defaults] = useState(() => reminderFormDefaults(reminder, reference));
  const [date, setDate] = useState(() => new Date(defaults.date));
  const zh = i18n.locale === "zh-CN";
  const [durationMinutes, setDuration] = useState(reminder?.durationMinutes ?? 30);
  const [alarmMinutes, setAlarm] = useState(reminder?.alarmMinutes ?? 0);
  const [editingEnd, setEditingEnd] = useState(false);
  const [isDatePickerVisible, setDatePickerVisibility] = useState(false);
  const [repeatFrequency, setRepeatFrequency] = useState(1);
  const recurringReminderFeature = useIsFeatureAvailable("recurringReminders");
  const activeReminderFeature = useIsFeatureAvailable("activeReminders");
  const formRef = useRef(
    createFormRef({
      title: defaults.title,
      description: defaults.description
    })
  );
  const titleRef = useRef<TextInput>(null);
  const descriptionRef = useRef<TextInput>(null);
  const timer = useRef<NodeJS.Timeout>(undefined);
  const referencedNotes = usePromise(
    () =>
      reminder?.id
        ? db.relations
            .to({ id: reminder.id, type: "reminder" }, "note")
            .resolve()
        : null,
    [reminder?.id]
  );
  const [dateError, setDateError] = useState<string>();
  const [selectDayError, setSelectDayError] = useState<string>();
  React.useEffect(() => {
    const shortcut = useSettingStore.getState().pendingShortcut;
    if (shortcut?.type === "notesnook.action.newreminder") {
      useSettingStore.setState({
        pendingShortcut: null
      });
    }
  }, []);
  useEffect(() => {
    if (reference || activeReminderFeature === undefined) return;
    if (!activeReminderFeature.isAllowed) {
      presentDialog({
        title: strings.reminders(),
        paragraph: featureRestrictionMessage(activeReminderFeature),
        positiveText: strings.ok(),
        onClose: () => {
          props.navigation.navigate("FluidPanelsView" as any);
        }
      });
    }
  }, [activeReminderFeature, reference]);

  const showDatePicker = () => {
    setDatePickerVisibility(true);
  };

  const hideDatePicker = () => {
    setDatePickerVisibility(false);
  };

  const handleConfirm = (date: Date) => {
    timer.current = setTimeout(() => {
      setDateError(undefined);
      hideDatePicker();
      setDate(date);
    }, 10);
  };
  function nth(n: number) {
    return (
      ["st", "nd", "rd"][(((((n < 0 ? -n : n) + 90) % 100) - 10) % 10) - 1] ||
      "th"
    );
  }

  function getSelectedDaysText(selectedDays: number[]) {
    const text = selectedDays
      .sort((a, b) => a - b)
      .map((day, index) => {
        const isLast = index === selectedDays.length - 1;
        const isSecondLast = index === selectedDays.length - 2;
        const joinWith = isSecondLast ? " & " : isLast ? "" : ", ";
        return recurringMode === RecurringModes.Week
          ? strings.weekDayNames[day as keyof typeof strings.weekDayNames]() +
              joinWith
          : `${day}${nth(day)} ${joinWith}`;
      })
      .join("");
    return text;
  }

  const saving = useRef(false);
  const savedId = useRef(reminder?.id);
  async function saveReminder() {
    if (saving.current) return;
    saving.current = true;
    try {
      if (!formRef.current.validate()) return;
      const scheduledDate = dayjs(date).startOf("minute").valueOf();
      if (scheduledDate <= Date.now() && reminderMode === "once") {
        setDateError(strings.dateError());
        return;
      }

      if (
        reminderMode === ReminderModes.Repeat &&
        recurringMode !== "day" &&
        recurringMode !== "year" &&
        selectedDays.length === 0
      ) {
        setSelectDayError(strings.selectDayError());
        return;
      }

      if (!date && reminderMode !== ReminderModes.Permanent) return;



      const reminderId = await db.reminders?.add({
        id: savedId.current,
        date: scheduledDate,
        durationMinutes,
        alarmMinutes,
        priority: reminder?.priority ?? (reference ? "urgent" : SettingsService.get().reminderNotificationMode),
        title: formRef.current.getValue("title"),
        description: formRef.current.getValue("description"),
        recurringMode: recurringMode,
        selectedDays: selectedDays,
        mode: reminderMode,
        localOnly: reminderMode === "permanent",
        snoozeUntil:
          scheduledDate > Date.now() ? undefined : reminder?.snoozeUntil,
        disabled: false
      });
      if (!reminderId) return;
      savedId.current = reminderId;
      const _reminder = await db.reminders?.reminder(reminderId);

      if (reference && _reminder && !reminder) {
        await db.relations?.add(reference, {
          id: _reminder?.id as string,
          type: _reminder?.type
        });
      }

      const inCalendar = await syncSystemCalendar(true);
      if (!inCalendar) {
        if (await Notifications.checkAndRequestPermissions(true)) {
          await Notifications.scheduleNotification(_reminder);
        }
        Alert.alert(zh ? "提醒已保存" : "Reminder saved",
          zh ? "允许 Lume 访问系统日历后，将自动补入日程。" : "Allow calendar access to add this event automatically.",
          [{ text: strings.ok() }, {
            text: zh ? "打开设置" : "Open settings", onPress: () => { void Linking.openSettings(); }
          }]);
      }

      Navigation.queueRoutesForUpdate();
      useRelationStore.getState().update();
      handleBackNavigation();
    } catch (e) {
      ToastManager.error(e as Error, undefined);
    } finally {
      saving.current = false;
    }
  }

  const KeyboardViewIOS = Platform.OS === "ios" ? KeyboardAvoidingView : View;

  return (
    <SafeAreaView
      style={{
        backgroundColor: colors.primary.background,
        flex: 1
      }}
    >
      <KeyboardViewIOS
        behavior="padding"
        style={{
          flex: 1
        }}
      >
        <Header
          title={reminder ? strings.editReminder() : strings.newReminder()}
          canGoBack
          onLeftMenuButtonPress={handleBackNavigation}
          rightButton={{
            name: "check",
            onPress: saveReminder
          }}
        />
        <ScrollView
          style={{
            marginBottom: DDS.isTab ? 25 : undefined,
            paddingHorizontal: DefaultAppStyles.GAP
          }}
          contentContainerStyle={{
            gap: DefaultAppStyles.GAP_VERTICAL
          }}
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
        >
          <FormInput
            name="title"
            validators={[validators.required(strings.titleIsRequired())]}
            formRef={formRef}
            fwdRef={titleRef}
            defaultValue={defaults.title}
            placeholder={strings.remindeMeOf()}
            wrapperStyle={{
              marginTop: DefaultAppStyles.GAP_VERTICAL
            }}
            onSubmitEditing={() => {
              descriptionRef.current?.focus();
            }}
          />

          <FormInput
            name="description"
            validators={[]}
            formRef={formRef}
            defaultValue={defaults.description}
            fwdRef={descriptionRef}
            placeholder={strings.addShortNote()}
            containerStyle={{
              maxHeight: 80
            }}
            multiline
            textAlignVertical="top"
            inputStyle={{
              minHeight: 80,
              paddingVertical: DefaultAppStyles.GAP_VERTICAL
            }}
            height={80}
          />

          <ScrollView
            style={{
              flexDirection: "row"
            }}
            horizontal
          >
            {Object.keys(ReminderModes).filter((mode) => mode !== "Permanent" || reminder?.mode === "permanent").map((mode) => (
              <Button
                key={mode}
                title={strings.reminderModes(
                  ReminderModes[mode as keyof typeof ReminderModes] as string
                )}
                style={{
                  paddingVertical: DefaultAppStyles.GAP_VERTICAL_SMALL,
                  marginRight: DefaultAppStyles.GAP_SMALL
                }}
                height={35}
                type={
                  reminderMode ===
                  ReminderModes[mode as keyof typeof ReminderModes]
                    ? "selectedAccent"
                    : "plain"
                }
                onPress={() => {
                  if (
                    mode === "Repeat" &&
                    recurringReminderFeature &&
                    !recurringReminderFeature.isAllowed
                  ) {
                    showFeatureUnavailable(recurringReminderFeature);
                    return;
                  }

                  setReminderMode(
                    ReminderModes[
                      mode as keyof typeof ReminderModes
                    ] as Reminder["mode"]
                  );
                  if (mode === "Repeat") {
                    setSelectedDays((days) => {
                      if (days.length > 0) return days;
                      if (days.indexOf(date.getDay()) > -1) {
                        return days;
                      }
                      days.push(date.getDay());
                      return [...days];
                    });
                  }
                }}
              />
            ))}
          </ScrollView>

          {reminderMode === ReminderModes.Repeat ? (
            <View
              style={{
                backgroundColor: colors.secondary.background,
                padding: DefaultAppStyles.GAP,
                borderRadius: defaultBorderRadius
              }}
            >
              <ScrollView
                style={{
                  flexDirection: "row",
                  marginBottom:
                    recurringMode === "day" || recurringMode === "year"
                      ? 0
                      : 12
                }}
                horizontal
                showsHorizontalScrollIndicator={false}
              >
                {Object.keys(RecurringModes).map((mode) => (
                  <Button
                    key={mode}
                    title={strings.recurringModes(
                      RecurringModes[mode as keyof typeof RecurringModes]
                    )}
                    style={{
                      marginRight: 6,
                      borderRadius: 100,
                      paddingVertical: DefaultAppStyles.GAP_VERTICAL_SMALL
                    }}
                    type={
                      recurringMode ===
                      RecurringModes[mode as keyof typeof RecurringModes]
                        ? "selected"
                        : "plain"
                    }
                    onPress={() => {
                      setRecurringMode(
                        RecurringModes[
                          mode as keyof typeof RecurringModes
                        ] as Reminder["recurringMode"]
                      );
                      setSelectedDays([]);
                      setRepeatFrequency(1);
                    }}
                  />
                ))}
              </ScrollView>

              <ScrollView showsHorizontalScrollIndicator={false} horizontal>
                {recurringMode === RecurringModes.Daily ||
                recurringMode === RecurringModes.Year
                  ? null
                  : recurringMode === RecurringModes.Week
                    ? (weekFormat === "Mon" ? WeekDaysMon : WeekDays).map(
                        (item) => (
                          <Button
                            key={strings.weekDayNamesShort[
                              item as keyof typeof strings.weekDayNamesShort
                            ]()}
                            title={strings.weekDayNamesShort[
                              item as keyof typeof strings.weekDayNamesShort
                            ]()}
                            type={
                              selectedDays.indexOf(item) > -1
                                ? "selected"
                                : "plain"
                            }
                            fontSize={AppFontSize.xs}
                            style={{
                              height: 40,
                              borderRadius: 100,
                              marginRight: 10
                            }}
                            onPress={() => {
                              setSelectedDays((days) => {
                                if (days.indexOf(item) > -1) {
                                  days.splice(days.indexOf(item), 1);
                                  return [...days];
                                }
                                days.push(item);
                                return [...days];
                              });
                            }}
                          />
                        )
                      )
                    : MonthDays.map((item, index) => (
                        <Button
                          key={index + "monthday"}
                          title={index + 1 + ""}
                          type={
                            selectedDays.indexOf(index + 1) > -1
                              ? "selected"
                              : "plain"
                          }
                          fontSize={AppFontSize.xs}
                          style={{
                            height: 40,
                            borderRadius: 100,
                            marginRight: 10
                          }}
                          onPress={() => {
                            setSelectedDays((days) => {
                              if (days.indexOf(index + 1) > -1) {
                                days.splice(days.indexOf(index + 1), 1);
                                return [...days];
                              }
                              days.push(index + 1);
                              return [...days];
                            });
                          }}
                        />
                      ))}
              </ScrollView>
              {selectDayError ? (
                <Paragraph
                  size={AppFontSize.xs}
                  style={{
                    marginTop: DefaultAppStyles.GAP_VERTICAL,
                    color: colors.error.icon
                  }}
                >
                  <AppIcon
                    color={colors.error.accent}
                    name="alert-circle-outline"
                    size={AppFontSize.sm - 1}
                  />{" "}
                  {selectDayError}
                </Paragraph>
              ) : null}
            </View>
          ) : null}

          {reminderMode === ReminderModes.Permanent ? null : (
            <View
              style={{
                width: "100%",
                flexDirection: "column",
                justifyContent: "center",
                alignItems: "center"
              }}
            >
              <DateTimePickerModal
                isVisible={isDatePickerVisible}
                mode="datetime"
                minimumDate={
                  reminderMode === "once" ? dayjs().toDate() : new Date(0)
                }
                onConfirm={handleConfirm}
                onCancel={hideDatePicker}
                isDarkModeEnabled={isDark}
                firstDayOfWeek={weekFormat === "Mon" ? 1 : 0}
                is24Hour={db.settings.getTimeFormat() === "24-hour"}
                date={date || new Date(Date.now())}
                themeVariant={isDark ? "dark" : "light"}
              />

              <DatePicker
                date={date}
                minimumDate={
                  reminderMode === "once" ? dayjs().toDate() : new Date(0)
                }
                maximumDate={dayjs(date).add(3, "months").toDate()}
                onDateChange={handleConfirm}
                theme={isDark ? "dark" : "light"}
                is24hourSource="locale"
                locale={i18n.locale === "zh-CN" ? "zh-CN" : db.settings?.getTimeFormat() === "24-hour" ? "en_GB" : "en_US"}
                mode={
                  reminderMode === ReminderModes.Repeat &&
                  recurringMode !== "year"
                    ? "time"
                    : "datetime"
                }
              />

              {reminderMode === ReminderModes.Repeat ? null : (
                <Button
                  style={{
                    width: "100%"
                  }}
                  title={
                    date
                      ? getFormattedDate(date, "date-time")
                      : strings.selectDate()
                  }
                  type={date ? "secondaryAccented" : "secondary"}
                  icon="calendar"
                  fontSize={AppFontSize.sm}
                  onPress={() => {
                    showDatePicker();
                  }}
                />
              )}

              {dateError ? (
                <Paragraph
                  size={AppFontSize.xs}
                  style={{
                    marginTop: DefaultAppStyles.GAP_VERTICAL,
                    color: colors.error.icon
                  }}
                >
                  <AppIcon
                    color={colors.error.accent}
                    name="alert-circle-outline"
                    size={AppFontSize.sm - 1}
                  />{" "}
                  {dateError}
                </Paragraph>
              ) : null}
            </View>
          )}

          {reminderMode === ReminderModes.Once ||
          reminderMode === ReminderModes.Permanent ? null : (
            <View
              style={{
                borderRadius: defaultBorderRadius,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "flex-start"
              }}
            >
              <>
                <Paragraph
                  size={AppFontSize.xxs}
                  color={colors.secondary.paragraph}
                >
                  {recurringMode === RecurringModes.Daily
                    ? strings.reminderRepeatStrings.day(
                        dayjs(date).format("hh:mm A")
                      )
                    : recurringMode === RecurringModes.Year
                      ? strings.reminderRepeatStrings.year(
                          dayjs(date).format("dddd, MMMM D, h:mm A")
                        )
                      : selectedDays.length === 7 &&
                          recurringMode === RecurringModes.Week
                        ? strings.reminderRepeatStrings.week.daily(
                            dayjs(date).format("hh:mm A")
                          )
                        : selectedDays.length === 0
                          ? strings.reminderRepeatStrings[
                              recurringMode as "week" | "month"
                            ].selectDays()
                          : strings.reminderRepeatStrings.repeats(
                              repeatFrequency,
                              recurringMode as string,
                              getSelectedDaysText(selectedDays),
                              dayjs(date).format("hh:mm A")
                            )}
                </Paragraph>
              </>
            </View>
          )}

          <Paragraph>{zh ? "开始时间" : "Start"} · {getFormattedDate(date, "date-time")}</Paragraph>
          <Button type="secondary" title={(zh ? "结束时间" : "End") + " · " +
            getFormattedDate(new Date(date.getTime() + durationMinutes * 60000), "date-time")}
            onPress={() => setEditingEnd(true)} />
          <DateTimePickerModal isVisible={editingEnd} mode="datetime"
            date={new Date(date.getTime() + durationMinutes * 60000)}
            minimumDate={new Date(date.getTime() + 60000)}
            onCancel={() => setEditingEnd(false)}
            onConfirm={(end) => {
              setEditingEnd(false);
              setDuration(Math.max(1, Math.round((end.getTime() - date.getTime()) / 60000)));
            }} />
          <Paragraph>{zh ? "日历提醒" : "Calendar alert"}</Paragraph>
          <ScrollView horizontal>
            {[0, 5, 15, 30].map((min) => (
              <Button key={min} type={alarmMinutes === min ? "selected" : "plain"}
                title={min ? (zh ? `提前 ${min} 分钟` : `${min} min before`) : (zh ? "日程开始时" : "At start")}
                onPress={() => setAlarm(min)} />
            ))}
          </ScrollView>
          {reference && reminder ? (
            <Button
              title={strings.delete()}
              type="plain"
              onPress={async () => {
                try {
                  await db.reminders.remove(reminder.id);
                  await Notifications.clearAllPendingTriggersForId(reminder.id);
                  useRelationStore.getState().update();
                  Navigation.queueRoutesForUpdate();
                  handleBackNavigation();
                } catch (error) {
                  ToastManager.error(error as Error, undefined);
                }
              }}
            />
          ) : null}

          <ReminderTime
            reminder={reminder}
            style={{
              width: "100%",
              justifyContent: "flex-start",
              paddingVertical: DefaultAppStyles.GAP_VERTICAL_SMALL,
              alignSelf: "flex-start"
            }}
          />

          {referencedNotes &&
          referencedNotes.status === "fulfilled" &&
          referencedNotes.value !== null &&
          referencedNotes.value?.length > 0 ? (
            <View
              style={{
                gap: DefaultAppStyles.GAP_VERTICAL
              }}
            >
              <Heading size={AppFontSize.md}>{strings.referencedIn()}</Heading>
              {referencedNotes.value.map((item) => (
                <Pressable
                  key={item.id}
                  style={{
                    justifyContent: "space-between",
                    flexDirection: "row",
                    paddingHorizontal: DefaultAppStyles.GAP,
                    paddingVertical: DefaultAppStyles.GAP_VERTICAL
                  }}
                  onPress={() => {
                    Navigation.navigate("FluidPanelsView");
                    fluidTabsRef.current?.goToPage("editor");
                    eSendEvent(eOnLoadNote, {
                      item: item
                    });
                  }}
                  type="secondary"
                >
                  <Paragraph>{item.title}</Paragraph>
                  <TimeSince
                    style={{
                      fontSize: AppFontSize.xxs,
                      color: colors.secondary.paragraph,
                      marginRight: 6
                    }}
                    time={item.dateEdited}
                    updateFrequency={
                      Date.now() - item.dateEdited < 60000 ? 2000 : 60000
                    }
                  />
                </Pressable>
              ))}
            </View>
          ) : null}
        </ScrollView>
      </KeyboardViewIOS>
    </SafeAreaView>
  );
}

AddReminder.present = (reminder?: Reminder, reference?: Note) => {
  Navigation.navigate("AddReminder", {
    reminder,
    reference
  });
};

AddReminder.forNote = async (note: Note) => {
  try {
    const reminders = await db.relations.from(note, "reminder").resolve();
    const existing = reminders.find((item) => item.mode === "once") ?? reminders.find((item) => item.mode === "repeat");
    AddReminder.present(existing, note);
  } catch (error) {
    ToastManager.error(error as Error, undefined);
  }
};
