#pragma once
#include "index.hpp"
#include "protocol.hpp"

// The indexed volumes of this computer.
//
// Nothing runs while no client asks: changes are read from the USN journal at the start of each request,
// and only the first read of a volume happens on the maintenance thread. No volume handle stays open, so
// a drive can be removed.
namespace fx {

extern HANDLE stop_event;
inline bool stopping() { return WaitForSingleObject(stop_event, 0) == WAIT_OBJECT_0; }

// Looks at the drive letters. New NTFS drives are reported as being built from here on.
void survey();
// Wakes the maintenance thread.
void request_maintenance();
// Builds what is missing whenever asked, until the service stops.
void maintain();

// Brings the indexes up to date. Runs with the service's own rights, before impersonation.
void catch_up_all(ULONGLONG deadline);

// Both run while impersonating the caller.
void status(Answer& answer);
void search(const Query& q, Answer& answer, const Expired& expired);

} // namespace fx
