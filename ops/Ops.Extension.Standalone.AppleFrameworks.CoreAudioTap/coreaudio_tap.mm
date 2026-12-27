#include <node_api.h>
#import <Foundation/Foundation.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <AudioToolbox/AudioToolbox.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Accelerate/Accelerate.h>
#include <vector>
#include <string>
#include <mutex>
#include <deque>
#include <algorithm>
#include <cmath>
#include <libproc.h>

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability-new"

// Structures for query results
struct SharedWindow {
    uint32_t pid;
    std::string title;
    std::string appName;
};

struct ShareableContentResult {
    std::vector<SharedWindow> windows;
};

// Global audio buffer state
static std::mutex g_audio_mutex;
static std::deque<float> g_left_ring;
static std::deque<float> g_right_ring;
static std::deque<float> g_mono_ring;
static uint64_t g_mono_write_seq = 0;
static uint64_t g_last_read_seq = 0;
static int g_stale_reads = 0;

// Tap & Aggregate Device state
static AudioObjectID g_tap_id = kAudioObjectUnknown;
static AudioObjectID g_agg_device = kAudioObjectUnknown;
static AudioDeviceIOProcID g_proc_id = nullptr;
static bool g_is_capturing = false;
static double g_sample_rate = 48000.0;

// Audio device I/O callback
static OSStatus AudioDeviceIOCallback(
    AudioObjectID inDevice,
    const AudioTimeStamp* inNow,
    const AudioBufferList* inInputData,
    const AudioTimeStamp* inInputTime,
    AudioBufferList* outOutputData,
    const AudioTimeStamp* inOutputTime,
    void* inClientData
) {
    if (!inInputData || inInputData->mNumberBuffers == 0) {
        return noErr;
    }

    std::lock_guard<std::mutex> lock(g_audio_mutex);

    UInt32 numBuffers = inInputData->mNumberBuffers;
    if (numBuffers == 1) {
        const AudioBuffer& buf = inInputData->mBuffers[0];
        if (buf.mData && buf.mDataByteSize > 0) {
            const float* samples = static_cast<const float*>(buf.mData);
            UInt32 channels = buf.mNumberChannels > 0 ? buf.mNumberChannels : 2;
            UInt32 totalSamples = buf.mDataByteSize / sizeof(float);
            UInt32 frameCount = totalSamples / channels;

            for (UInt32 i = 0; i < frameCount; ++i) {
                float l = samples[i * channels];
                float r = (channels > 1) ? samples[i * channels + 1] : l;
                g_left_ring.push_back(l);
                g_right_ring.push_back(r);
                g_mono_ring.push_back(0.5f * (l + r));
            }
        }
    } else if (numBuffers >= 2) {
        const AudioBuffer& bufL = inInputData->mBuffers[0];
        const AudioBuffer& bufR = inInputData->mBuffers[1];
        if (bufL.mData && bufR.mData && bufL.mDataByteSize > 0) {
            const float* leftSamples = static_cast<const float*>(bufL.mData);
            const float* rightSamples = static_cast<const float*>(bufR.mData);
            UInt32 frameCount = std::min(bufL.mDataByteSize, bufR.mDataByteSize) / sizeof(float);

            for (UInt32 i = 0; i < frameCount; ++i) {
                float l = leftSamples[i];
                float r = rightSamples[i];
                g_left_ring.push_back(l);
                g_right_ring.push_back(r);
                g_mono_ring.push_back(0.5f * (l + r));
            }
        }
    }

    // Bound ring buffers
    const size_t maxSamples = 96000;
    while (g_left_ring.size() > maxSamples) {
        g_left_ring.pop_front();
        g_right_ring.pop_front();
    }
    const size_t maxMonoSamples = 8192;
    while (g_mono_ring.size() > maxMonoSamples) {
        g_mono_ring.pop_front();
    }
    g_mono_write_seq++;

    return noErr;
}

static void CleanUpTap() {
    if (g_agg_device != kAudioObjectUnknown) {
        if (g_proc_id) {
            AudioDeviceStop(g_agg_device, g_proc_id);
            AudioDeviceDestroyIOProcID(g_agg_device, g_proc_id);
            g_proc_id = nullptr;
        }
        AudioHardwareDestroyAggregateDevice(g_agg_device);
        g_agg_device = kAudioObjectUnknown;
    }

    if (g_tap_id != kAudioObjectUnknown) {
        AudioHardwareDestroyProcessTap(g_tap_id);
        g_tap_id = kAudioObjectUnknown;
    }

    g_is_capturing = false;

    {
        std::lock_guard<std::mutex> lock(g_audio_mutex);
        g_left_ring.clear();
        g_right_ring.clear();
        g_mono_ring.clear();
        g_mono_write_seq = 0;
        g_last_read_seq = 0;
        g_stale_reads = 0;
    }
}

static AudioObjectID TranslatePIDToProcessObject(pid_t pid) {
    AudioObjectPropertyAddress addr = {
        kAudioHardwarePropertyTranslatePIDToProcessObject,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    AudioObjectID processObj = kAudioObjectUnknown;
    UInt32 size = sizeof(AudioObjectID);
    OSStatus status = AudioObjectGetPropertyData(
        kAudioObjectSystemObject,
        &addr,
        sizeof(pid_t),
        &pid,
        &size,
        &processObj
    );
    if (status != noErr) return kAudioObjectUnknown;
    return processObj;
}

static pid_t GetParentPID(pid_t pid) {
    if (pid <= 1) return 0;
    struct proc_bsdinfo info;
    int ret = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info));
    if (ret <= 0) return 0;
    return (pid_t)info.pbi_ppid;
}

static bool IsDescendantOrSelf(pid_t pid, pid_t ancestorPid) {
    pid_t curr = pid;
    for (int depth = 0; depth < 16 && curr > 1; ++depth) {
        if (curr == ancestorPid) return true;
        pid_t parent = GetParentPID(curr);
        if (parent <= 1 || parent == curr) break;
        curr = parent;
    }
    return curr == ancestorPid;
}

static NSArray<NSNumber*>* CollectProcessObjectsForTargetPID(pid_t targetPid) {
    NSMutableArray<NSNumber*>* result = [NSMutableArray array];

    AudioObjectPropertyAddress listAddr = {
        kAudioHardwarePropertyProcessObjectList,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };

    UInt32 dataSize = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &listAddr, 0, nullptr, &dataSize) == noErr && dataSize > 0) {
        UInt32 count = dataSize / sizeof(AudioObjectID);
        std::vector<AudioObjectID> procObjs(count);
        if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &listAddr, 0, nullptr, &dataSize, procObjs.data()) == noErr) {
            count = dataSize / sizeof(AudioObjectID);
            for (UInt32 i = 0; i < count; ++i) {
                AudioObjectID obj = procObjs[i];
                AudioObjectPropertyAddress pidAddr = {
                    kAudioProcessPropertyPID,
                    kAudioObjectPropertyScopeGlobal,
                    kAudioObjectPropertyElementMain
                };
                pid_t procPid = 0;
                UInt32 pidSize = sizeof(pid_t);
                if (AudioObjectGetPropertyData(obj, &pidAddr, 0, nullptr, &pidSize, &procPid) == noErr && procPid > 0) {
                    if (IsDescendantOrSelf(procPid, targetPid)) {
                        [result addObject:@(obj)];
                    }
                }
            }
        }
    }

    if (result.count == 0) {
        AudioObjectID directObj = TranslatePIDToProcessObject(targetPid);
        if (directObj != kAudioObjectUnknown) {
            [result addObject:@(directObj)];
        }
    }

    return result;
}
static NSString* GetTapUID(AudioObjectID tapID) {
    AudioObjectPropertyAddress addr = {
        kAudioTapPropertyUID,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    CFStringRef uidRef = nullptr;
    UInt32 size = sizeof(CFStringRef);
    OSStatus status = AudioObjectGetPropertyData(tapID, &addr, 0, nullptr, &size, &uidRef);
    if (status == noErr && uidRef != nullptr) {
        NSString* str = [NSString stringWithString:(__bridge NSString*)uidRef];
        CFRelease(uidRef);
        return str;
    }
    return nil;
}

// getShareableContent callback marshaller
static void HandleShareableContentCallback(napi_env env, napi_value js_cb, void* context, void* data) {
    ShareableContentResult *result = static_cast<ShareableContentResult *>(data);

    napi_value resultObj;
    napi_create_object(env, &resultObj);

    napi_value windowsArr;
    napi_create_array(env, &windowsArr);
    for (size_t i = 0; i < result->windows.size(); ++i) {
        const auto &w = result->windows[i];
        napi_value obj;
        napi_create_object(env, &obj);

        napi_value valPid, valTitle, valAppName;
        napi_create_uint32(env, w.pid, &valPid);
        napi_create_string_utf8(env, w.title.c_str(), NAPI_AUTO_LENGTH, &valTitle);
        napi_create_string_utf8(env, w.appName.c_str(), NAPI_AUTO_LENGTH, &valAppName);

        napi_set_named_property(env, obj, "pid", valPid);
        napi_set_named_property(env, obj, "title", valTitle);
        napi_set_named_property(env, obj, "appName", valAppName);

        napi_set_element(env, windowsArr, i, obj);
    }

    napi_set_named_property(env, resultObj, "windows", windowsArr);

    napi_value global;
    napi_get_global(env, &global);

    napi_value retVal;
    napi_value args[2] = { nullptr };
    napi_get_null(env, &args[0]);
    args[1] = resultObj;

    napi_call_function(env, global, js_cb, 2, args, &retVal);

    delete result;
}

// N-API: getShareableContent(callback)
napi_value GetShareableContent(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = { nullptr };
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);

    if (argc < 1) {
        napi_throw_type_error(env, nullptr, "Callback function required");
        return nullptr;
    }

    napi_value resource_name;
    napi_create_string_utf8(env, "CoreAudioTapShareableContentQuery", NAPI_AUTO_LENGTH, &resource_name);

    __block napi_threadsafe_function tsfn = nullptr;
    napi_create_threadsafe_function(
        env,
        args[0],
        nullptr,
        resource_name,
        0,
        1,
        nullptr,
        nullptr,
        nullptr,
        HandleShareableContentCallback,
        &tsfn
    );

    CFArrayRef windowList = CGWindowListCopyWindowInfo(kCGWindowListOptionAll | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
    ShareableContentResult *result = new ShareableContentResult();

    if (windowList) {
        CFIndex count = CFArrayGetCount(windowList);
        for (CFIndex i = 0; i < count; ++i) {
            CFDictionaryRef windowInfo = (CFDictionaryRef)CFArrayGetValueAtIndex(windowList, i);

            CFNumberRef layerNum = (CFNumberRef)CFDictionaryGetValue(windowInfo, kCGWindowLayer);
            int layer = 0;
            if (layerNum) CFNumberGetValue(layerNum, kCFNumberIntType, &layer);
            if (layer != 0) continue;

            CFStringRef titleStr = (CFStringRef)CFDictionaryGetValue(windowInfo, kCGWindowName);
            CFStringRef appStr = (CFStringRef)CFDictionaryGetValue(windowInfo, kCGWindowOwnerName);
            CFNumberRef pidNum = (CFNumberRef)CFDictionaryGetValue(windowInfo, kCGWindowOwnerPID);

            if (!pidNum || !appStr) continue;

            uint32_t pid = 0;
            CFNumberGetValue(pidNum, kCFNumberIntType, &pid);

            char titleBuf[256] = {0};
            if (titleStr) CFStringGetCString(titleStr, titleBuf, sizeof(titleBuf), kCFStringEncodingUTF8);

            char appBuf[256] = {0};
            CFStringGetCString(appStr, appBuf, sizeof(appBuf), kCFStringEncodingUTF8);

            if (strlen(appBuf) == 0) continue;

            SharedWindow w;
            w.pid = pid;
            w.title = titleBuf;
            w.appName = appBuf;
            result->windows.push_back(w);
        }
        CFRelease(windowList);
    }

    napi_call_threadsafe_function(tsfn, result, napi_tsfn_blocking);
    napi_release_threadsafe_function(tsfn, napi_tsfn_release);

    return nullptr;
}

// N-API: startCapture(options)
napi_value StartCapture(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = { nullptr };
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);

    if (argc < 1) {
        napi_throw_type_error(env, nullptr, "Options argument required");
        return nullptr;
    }

    napi_value valType, valPid;
    napi_get_named_property(env, args[0], "type", &valType);
    napi_get_named_property(env, args[0], "pid", &valPid);

    size_t typeLen = 0;
    napi_get_value_string_utf8(env, valType, nullptr, 0, &typeLen);
    std::string typeStr(typeLen, '\0');
    napi_get_value_string_utf8(env, valType, &typeStr[0], typeLen + 1, &typeLen);

    uint32_t targetPid = 0;
    napi_get_value_uint32(env, valPid, &targetPid);

    CleanUpTap();

    if (@available(macOS 14.2, *)) {
        @autoreleasepool {
            CATapDescription* tapDesc = nil;
            if (typeStr == "system") {
                tapDesc = [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:@[]];
            } else {
                NSArray<NSNumber*>* procObjs = CollectProcessObjectsForTargetPID((pid_t)targetPid);
                if (procObjs.count == 0) {
                    napi_throw_error(env, nullptr, "Target PID (and child processes) do not have an active CoreAudio process object");
                    return nullptr;
                }
                tapDesc = [[CATapDescription alloc] initStereoMixdownOfProcesses:procObjs];
            }

            if (!tapDesc) {
                napi_throw_error(env, nullptr, "Failed to create CATapDescription");
                return nullptr;
            }

            tapDesc.name = @"CablesCoreAudioTap";
            tapDesc.privateTap = YES;
            tapDesc.muteBehavior = CATapUnmuted;

            OSStatus status = AudioHardwareCreateProcessTap(tapDesc, &g_tap_id);
            if (status != noErr || g_tap_id == kAudioObjectUnknown) {
                std::string msg = "AudioHardwareCreateProcessTap failed (OSStatus " + std::to_string(status) + ")";
                napi_throw_error(env, nullptr, msg.c_str());
                return nullptr;
            }

            NSString* tapUID = GetTapUID(g_tap_id);
            if (!tapUID) {
                CleanUpTap();
                napi_throw_error(env, nullptr, "Failed to read tap UID");
                return nullptr;
            }

            NSString* aggUID = [[NSUUID UUID] UUIDString];
            NSDictionary* aggDesc = @{
                @(kAudioAggregateDeviceNameKey): @"CablesCoreAudioTapAggregate",
                @(kAudioAggregateDeviceUIDKey): aggUID,
                @(kAudioAggregateDeviceIsPrivateKey): @YES,
                @(kAudioAggregateDeviceIsStackedKey): @NO,
                @(kAudioAggregateDeviceTapAutoStartKey): @YES,
                @(kAudioAggregateDeviceTapListKey): @[
                    @{
                        @(kAudioSubTapUIDKey): tapUID,
                        @(kAudioSubTapDriftCompensationKey): @YES
                    }
                ]
            };

            status = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)aggDesc, &g_agg_device);
            if (status != noErr || g_agg_device == kAudioObjectUnknown) {
                CleanUpTap();
                std::string msg = "AudioHardwareCreateAggregateDevice failed (OSStatus " + std::to_string(status) + ")";
                napi_throw_error(env, nullptr, msg.c_str());
                return nullptr;
            }

            // Query aggregate device sample rate
            AudioObjectPropertyAddress srAddr = {
                kAudioDevicePropertyNominalSampleRate,
                kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain
            };
            Float64 sr = 48000.0;
            UInt32 srSize = sizeof(Float64);
            if (AudioObjectGetPropertyData(g_agg_device, &srAddr, 0, nullptr, &srSize, &sr) == noErr && sr > 0) {
                g_sample_rate = sr;
            }

            status = AudioDeviceCreateIOProcID(g_agg_device, AudioDeviceIOCallback, nullptr, &g_proc_id);
            if (status != noErr) {
                CleanUpTap();
                std::string msg = "AudioDeviceCreateIOProcID failed (OSStatus " + std::to_string(status) + ")";
                napi_throw_error(env, nullptr, msg.c_str());
                return nullptr;
            }

            status = AudioDeviceStart(g_agg_device, g_proc_id);
            if (status != noErr) {
                CleanUpTap();
                std::string msg = "AudioDeviceStart failed (OSStatus " + std::to_string(status) + ")";
                napi_throw_error(env, nullptr, msg.c_str());
                return nullptr;
            }

            g_is_capturing = true;
        }
    } else {
        napi_throw_error(env, nullptr, "macOS 14.2+ required for CoreAudio process taps");
        return nullptr;
    }

    napi_value valTrue;
    napi_get_boolean(env, true, &valTrue);
    return valTrue;
}

// N-API: stopCapture()
napi_value StopCapture(napi_env env, napi_callback_info info) {
    CleanUpTap();
    napi_value valTrue;
    napi_get_boolean(env, true, &valTrue);
    return valTrue;
}

// N-API: getLatestAudioSamples(count)
napi_value GetLatestAudioSamples(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = { nullptr };
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);

    int32_t reqSamples = 2048;
    if (argc >= 1) {
        napi_get_value_int32(env, args[0], &reqSamples);
    }
    if (reqSamples < 1) reqSamples = 1;

    std::lock_guard<std::mutex> lock(g_audio_mutex);
    int count = std::min((int)g_left_ring.size(), reqSamples);

    napi_value obj;
    napi_create_object(env, &obj);

    napi_value valLeft, valRight;
    float *leftData = nullptr;
    float *rightData = nullptr;

    napi_create_arraybuffer(env, count * sizeof(float), (void **)&leftData, &valLeft);
    napi_create_arraybuffer(env, count * sizeof(float), (void **)&rightData, &valRight);

    for (int i = 0; i < count; ++i) {
        leftData[i] = g_left_ring[i];
        rightData[i] = g_right_ring[i];
    }

    g_left_ring.erase(g_left_ring.begin(), g_left_ring.begin() + count);
    g_right_ring.erase(g_right_ring.begin(), g_right_ring.begin() + count);

    napi_value viewLeft, viewRight;
    napi_create_typedarray(env, napi_float32_array, count, valLeft, 0, &viewLeft);
    napi_create_typedarray(env, napi_float32_array, count, valRight, 0, &viewRight);

    napi_set_named_property(env, obj, "left", viewLeft);
    napi_set_named_property(env, obj, "right", viewRight);

    return obj;
}

// N-API: getAnalysisData(fftSize)
napi_value GetAnalysisData(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1] = { nullptr };
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);

    int32_t fftSize = 512;
    if (argc >= 1) {
        napi_get_value_int32(env, args[0], &fftSize);
    }
    // Clamp to power of 2 between 64 and 2048
    int n = 64;
    while (n < fftSize && n < 2048) n <<= 1;
    fftSize = n;
    int halfN = fftSize / 2;

    std::vector<float> samples(fftSize, 0.0f);
    {
        std::lock_guard<std::mutex> lock(g_audio_mutex);
        if (g_mono_write_seq == g_last_read_seq) {
            g_stale_reads++;
            if (g_stale_reads >= 4) {
                g_mono_ring.clear();
            }
        } else {
            g_last_read_seq = g_mono_write_seq;
            g_stale_reads = 0;
        }

        size_t avail = g_mono_ring.size();
        if (avail > 0) {
            size_t copyCount = std::min(avail, (size_t)fftSize);
            size_t startIdx = avail - copyCount;
            size_t dstOffset = fftSize - copyCount;
            for (size_t i = 0; i < copyCount; ++i) {
                samples[dstOffset + i] = g_mono_ring[startIdx + i];
            }
        }
    }

    // RMS & Peak (with dither noise gate)
    float sumSq = 0.0f;
    float peak = 0.0f;
    for (int i = 0; i < fftSize; ++i) {
        float s = samples[i];
        float a = std::fabs(s);
        if (a > peak) peak = a;
        sumSq += s * s;
    }
    float rms = std::sqrt(sumSq / (float)fftSize);
    if (rms < 1e-5f) rms = 0.0f;
    if (peak < 1e-5f) peak = 0.0f;

    // Hann window + Accelerate vDSP real FFT
    std::vector<float> windowed(fftSize);
    std::vector<float> window(fftSize);
    vDSP_hann_window(window.data(), (vDSP_Length)fftSize, vDSP_HANN_NORM);
    vDSP_vmul(samples.data(), 1, window.data(), 1, windowed.data(), 1, (vDSP_Length)fftSize);

    vDSP_Length log2n = (vDSP_Length)std::log2((double)fftSize);
    FFTSetup fftSetup = vDSP_create_fftsetup(log2n, kFFTRadix2);

    std::vector<float> realp(halfN, 0.0f);
    std::vector<float> imagp(halfN, 0.0f);
    DSPSplitComplex splitComplex = { realp.data(), imagp.data() };

    vDSP_ctoz((const DSPComplex*)windowed.data(), 2, &splitComplex, 1, (vDSP_Length)halfN);
    vDSP_fft_zrip(fftSetup, &splitComplex, 1, log2n, kFFTDirection_Forward);

    std::vector<float> magnitudes(halfN, 0.0f);
    vDSP_zvmags(&splitComplex, 1, magnitudes.data(), 1, (vDSP_Length)halfN);
    vDSP_destroy_fftsetup(fftSetup);

    // Convert squared magnitudes to normalized 0..1 dB scale (-60 dB .. 0 dB)
    // vDSP_HANN_NORM (0.5 coherent gain) * vDSP_fft_zrip (2x real FFT) => full-scale sine = 0.5 * N
    const float scale = 4.0f / ((float)fftSize * (float)fftSize);
    const float minDb = -60.0f;
    const float maxDb = 0.0f;

    float bassSum = 0.0f, midSum = 0.0f, highSum = 0.0f;
    int bassCount = 0, midCount = 0, highCount = 0;
    double binHz = g_sample_rate / (double)fftSize;

    napi_value fftBuf, waveBuf;
    float* fftOut = nullptr;
    float* waveOut = nullptr;
    napi_create_arraybuffer(env, halfN * sizeof(float), (void**)&fftOut, &fftBuf);
    napi_create_arraybuffer(env, fftSize * sizeof(float), (void**)&waveOut, &waveBuf);

    for (int i = 0; i < fftSize; ++i) {
        waveOut[i] = samples[i];
    }

    for (int i = 0; i < halfN; ++i) {
        float mag = std::sqrt(std::max(0.0f, magnitudes[i] * scale));
        float db = (mag > 1e-7f) ? (20.0f * std::log10(mag)) : minDb;
        float norm = (db - minDb) / (maxDb - minDb);
        if (norm < 0.0f) norm = 0.0f;
        if (norm > 1.0f) norm = 1.0f;
        fftOut[i] = norm;

        double freq = (double)i * binHz;
        if (freq >= 20.0 && freq < 250.0) { bassSum += norm; bassCount++; }
        else if (freq >= 250.0 && freq < 2000.0) { midSum += norm; midCount++; }
        else if (freq >= 2000.0 && freq <= 16000.0) { highSum += norm; highCount++; }
    }
    if (bassCount == 0 && halfN > 1) {
        bassSum = fftOut[1];
        bassCount = 1;
    }

    napi_value viewFft, viewWave;
    napi_create_typedarray(env, napi_float32_array, halfN, fftBuf, 0, &viewFft);
    napi_create_typedarray(env, napi_float32_array, fftSize, waveBuf, 0, &viewWave);

    napi_value obj;
    napi_create_object(env, &obj);

    napi_value valRms, valPeak, valBass, valMid, valHigh, valSr;
    napi_create_double(env, (double)rms, &valRms);
    napi_create_double(env, (double)peak, &valPeak);
    napi_create_double(env, bassCount > 0 ? (double)(bassSum / bassCount) : 0.0, &valBass);
    napi_create_double(env, midCount > 0 ? (double)(midSum / midCount) : 0.0, &valMid);
    napi_create_double(env, highCount > 0 ? (double)(highSum / highCount) : 0.0, &valHigh);
    napi_create_double(env, g_sample_rate, &valSr);

    napi_set_named_property(env, obj, "rms", valRms);
    napi_set_named_property(env, obj, "peak", valPeak);
    napi_set_named_property(env, obj, "bass", valBass);
    napi_set_named_property(env, obj, "mid", valMid);
    napi_set_named_property(env, obj, "high", valHigh);
    napi_set_named_property(env, obj, "sampleRate", valSr);
    napi_set_named_property(env, obj, "fft", viewFft);
    napi_set_named_property(env, obj, "waveform", viewWave);

    return obj;
}

// Module Initialisation
napi_value InitModule(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        { "getShareableContent", nullptr, GetShareableContent, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "startCapture", nullptr, StartCapture, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "stopCapture", nullptr, StopCapture, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "getLatestAudioSamples", nullptr, GetLatestAudioSamples, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "getAnalysisData", nullptr, GetAnalysisData, nullptr, nullptr, nullptr, napi_default, nullptr }
    };
    napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, InitModule)
#pragma clang diagnostic pop
