#import <EventKit/EventKit.h>
#import <React/RCTBridgeModule.h>

@interface LumeCalendar : NSObject <RCTBridgeModule>
@property(nonatomic, strong) EKEventStore *store;
@end

@implementation LumeCalendar
RCT_EXPORT_MODULE()
+ (BOOL)requiresMainQueueSetup { return NO; }
- (EKEventStore *)store {
  if (!_store) _store = [[EKEventStore alloc] init];
  return _store;
}
@synthesize store = _store;

RCT_EXPORT_METHOD(requestAccess:(BOOL)prompt resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject) {
  EKAuthorizationStatus status = [EKEventStore authorizationStatusForEntityType:EKEntityTypeEvent];
  BOOL allowed = status == EKAuthorizationStatusAuthorized;
  if (@available(iOS 17.0, *)) allowed = status == EKAuthorizationStatusFullAccess;
  if (allowed || !prompt || status == EKAuthorizationStatusDenied || status == EKAuthorizationStatusRestricted) {
    resolve(@(allowed)); return;
  }
  void (^completion)(BOOL, NSError *) = ^(BOOL granted, NSError *error) {
    if (error) reject(@"calendar_access", error.localizedDescription, error);
    else resolve(@(granted));
  };
  dispatch_async(dispatch_get_main_queue(), ^{
    if (@available(iOS 17.0, *)) [self.store requestFullAccessToEventsWithCompletion:completion];
    else [self.store requestAccessToEntityType:EKEntityTypeEvent completion:completion];
  });
}

- (EKRecurrenceRule *)rule:(NSDictionary *)data {
  NSString *frequency = data[@"frequency"];
  if (![frequency length]) return nil;
  NSDictionary *types = @{@"day": @(EKRecurrenceFrequencyDaily), @"week": @(EKRecurrenceFrequencyWeekly),
                          @"month": @(EKRecurrenceFrequencyMonthly), @"year": @(EKRecurrenceFrequencyYearly)};
  NSMutableArray *week = [NSMutableArray array];
  if ([frequency isEqual:@"week"]) {
    for (NSNumber *day in data[@"days"]) [week addObject:[EKRecurrenceDayOfWeek dayOfWeek:day.integerValue + 1]];
  }
  NSArray *positions = nil;
  NSMutableArray *month = nil;
  if ([frequency isEqual:@"month"]) {
    NSArray *days = data[@"days"];
    NSInteger last = [days.lastObject integerValue];
    month = [NSMutableArray array];
    for (NSInteger day = 1; day <= last; day++) [month addObject:@(day)];
    positions = [[days subarrayWithRange:NSMakeRange(0, days.count - 1)] arrayByAddingObject:@(-1)];
  }
  return [[EKRecurrenceRule alloc] initRecurrenceWithFrequency:[types[frequency] integerValue] interval:1
        daysOfTheWeek:week.count ? week : nil daysOfTheMonth:month
        monthsOfTheYear:nil weeksOfTheYear:nil daysOfTheYear:nil setPositions:positions end:nil];
}

- (EKEvent *)find:(NSString *)marker record:(NSDictionary *)record start:(NSDate *)start calendar:(EKCalendar *)calendar {
  NSString *identifier = record[@"event"];
  EKEvent *event = identifier ? [self.store eventWithIdentifier:identifier] : nil;
  if ([event.URL.absoluteString isEqual:marker]) return event;
  // A provider can reassign identifiers. The marker also recovers interrupted inserts.
  for (NSDate *anchor in @[record[@"start"] ?: start, start]) {
    NSPredicate *p = [self.store predicateForEventsWithStartDate:[anchor dateByAddingTimeInterval:-1]
        endDate:[anchor dateByAddingTimeInterval:1] calendars:@[calendar]];
    for (EKEvent *match in [self.store eventsMatchingPredicate:p]) {
      if ([match.URL.absoluteString isEqual:marker]) return match;
    }
  }
  return nil;
}

RCT_EXPORT_METHOD(reconcile:(NSString *)owner events:(NSArray<NSDictionary *> *)events
                  resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
  NSUserDefaults *prefs = NSUserDefaults.standardUserDefaults;
  NSString *indexKey = [@"lume.calendar.events." stringByAppendingString:owner];
  NSMutableDictionary *index = [[prefs dictionaryForKey:indexKey] mutableCopy] ?: [NSMutableDictionary dictionary];
  if (!events.count && !index.count) { resolve(nil); return; }
  NSString *calendarKey = @"lume.calendar.identifier";
  NSString *calendarId = [prefs stringForKey:calendarKey];
  EKCalendar *calendar = calendarId ? [self.store calendarWithIdentifier:calendarId] : nil;
  NSError *error = nil;
  if (!calendar) {
    EKSource *source = self.store.defaultCalendarForNewEvents.source;
    for (EKSource *candidate in self.store.sources) {
      if (candidate.sourceType == EKSourceTypeLocal) { source = candidate; break; }
    }
    for (EKCalendar *c in [self.store calendarsForEntityType:EKEntityTypeEvent]) {
      if ([c.title isEqual:@"Lume"] && c.allowsContentModifications &&
          [c.source.sourceIdentifier isEqual:source.sourceIdentifier]) { calendar = c; break; }
    }
    if (!calendar) {
      calendar = [EKCalendar calendarForEntityType:EKEntityTypeEvent eventStore:self.store];
      calendar.title = @"Lume";
      calendar.source = source;
      if (!source || ![self.store saveCalendar:calendar commit:YES error:&error]) {
        calendar = self.store.defaultCalendarForNewEvents;
        if (!calendar.allowsContentModifications) { reject(@"calendar_write", @"没有可写的系统日历", error); return; }
      }
    }
    [prefs setObject:calendar.calendarIdentifier forKey:calendarKey];
  }
  NSMutableSet *removed = [NSMutableSet setWithArray:index.allKeys];
  for (NSDictionary *data in events) {
    NSString *key = data[@"id"];
    [removed removeObject:key];
    NSURLComponents *url = [[NSURLComponents alloc] init];
    url.scheme = @"lume"; url.host = @"reminder";
    url.path = [NSString stringWithFormat:@"/%@/%@", owner, key];
    NSDate *start = [NSDate dateWithTimeIntervalSince1970:[data[@"start"] doubleValue] / 1000.0];
    NSDate *end = [NSDate dateWithTimeIntervalSince1970:[data[@"end"] doubleValue] / 1000.0];
    NSDictionary *record = index[key];
    EKEvent *event = [self find:url.string record:record start:start calendar:calendar];
    BOOL existed = event != nil;
    if (!event) {
      event = [EKEvent eventWithEventStore:self.store];
      event.calendar = calendar;
      // Journal the lookup anchor before committing the external write.
      index[key] = @{@"start":start, @"marker":url.string};
      [prefs setObject:index forKey:indexKey];
    }
    NSInteger minutes = [data[@"alarm"] integerValue];
    BOOL hasAlarm = minutes >= 0;
    BOOL alarmMatches = hasAlarm ? event.alarms.count == 1 && !event.alarms.firstObject.absoluteDate &&
        event.alarms.firstObject.relativeOffset == -60 * minutes : !event.hasAlarms;
    NSString *ruleKey = [NSString stringWithFormat:@"%@:%@", data[@"frequency"], data[@"days"]];
    if (existed && [record[@"rule"] isEqual:ruleKey] && [event.title isEqual:data[@"title"]] &&
        [(event.notes ?: @"") isEqual:data[@"notes"]] && [event.startDate isEqual:start] &&
        [event.endDate isEqual:end] && alarmMatches) continue;
    event.URL = url.URL; event.title = data[@"title"]; event.notes = data[@"notes"];
    event.startDate = start; event.endDate = end;
    EKRecurrenceRule *rule = [self rule:data];
    event.recurrenceRules = rule ? @[rule] : nil;
    event.alarms = hasAlarm ? @[[EKAlarm alarmWithRelativeOffset:-60 * minutes]] : @[];
    if (![self.store saveEvent:event span:EKSpanFutureEvents commit:YES error:&error]) {
      reject(@"calendar_write", error.localizedDescription, error); return;
    }
    index[key] = @{@"event":event.eventIdentifier, @"start":start, @"marker":url.string, @"rule":ruleKey};
    [prefs setObject:index forKey:indexKey];
  }
  for (NSString *key in removed) {
    NSDictionary *record = index[key];
    EKEvent *event = [self find:record[@"marker"] record:record start:record[@"start"] calendar:calendar];
    if (event && ![self.store removeEvent:event span:EKSpanFutureEvents commit:YES error:&error]) {
      reject(@"calendar_remove", error.localizedDescription, error); return;
    }
    [index removeObjectForKey:key];
    [prefs setObject:index forKey:indexKey];
  }
  resolve(nil);
}
@end
