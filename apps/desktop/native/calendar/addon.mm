#import <Foundation/Foundation.h>
#import "../../../../packages/apple-calendar/LumeEventCalendar.h"
#include <napi.h>

class CalendarWork final : public Napi::AsyncWorker {
public:
  CalendarWork(Napi::Env env, std::string input, bool prompt)
      : Napi::AsyncWorker(env), result(Napi::Promise::Deferred::New(env)),
        input(std::move(input)), prompt(prompt) {}

  Napi::Promise promise() const { return result.Promise(); }

  void Execute() override {
    @autoreleasepool {
      @try {
        NSData *json = [NSData dataWithBytes:input.data() length:input.size()];
        NSError *error = nil;
        NSDictionary *request = [NSJSONSerialization JSONObjectWithData:json options:0 error:&error];
        if (!request) { SetError(error.localizedDescription.UTF8String); return; }
        LumeEventCalendar *calendar = [LumeEventCalendar new];
        dispatch_semaphore_t completed = dispatch_semaphore_create(0);
        __block NSString *failure = nil;
        __block BOOL authorized = NO;
        [calendar requestAccess:prompt resolver:^(id value) {
          authorized = [value boolValue]; dispatch_semaphore_signal(completed);
        } rejecter:^(NSString *code, NSString *message, NSError *err) {
          failure = message ?: code; dispatch_semaphore_signal(completed);
        }];
        dispatch_semaphore_wait(completed, DISPATCH_TIME_FOREVER);
        if (authorized) {
          [calendar reconcile:request[@"owner"] events:request[@"events"] resolver:^(id value) {}
              rejecter:^(NSString *code, NSString *message, NSError *err) { failure = message ?: code; }];
        }
        if (failure) SetError(failure.UTF8String);
        allowed = authorized;
      } @catch (NSException *exception) {
        SetError(exception.reason.UTF8String ?: "Calendar operation failed");
      }
    }
  }
  void OnOK() override { result.Resolve(Napi::Boolean::New(Env(), allowed)); }
  void OnError(const Napi::Error &error) override { result.Reject(error.Value()); }

private:
  Napi::Promise::Deferred result;
  std::string input;
  bool prompt;
  bool allowed = false;
};

static Napi::Object init(Napi::Env env, Napi::Object exports) {
  exports.Set("reconcile", Napi::Function::New(env, [](const Napi::CallbackInfo &info) {
    auto *work = new CalendarWork(info.Env(), info[0].As<Napi::String>().Utf8Value(),
                                  info[1].As<Napi::Boolean>().Value());
    auto promise = work->promise();
    work->Queue();
    return promise;
  }));
  return exports;
}
NODE_API_MODULE(lume_calendar, init)
