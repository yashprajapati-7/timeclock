// Staff requests (time adjustments and leave), shared by the browser (/shared/requests.js) and the server.

// Leave types offered on "Request leave". Edit this list to change the choices (the value is what is stored).
export const LEAVE_TYPES = [
  ['annual', 'Annual leave'],
  ['sick', 'Sick leave'],
  ['personal', "Personal / carer's leave"],
  ['unpaid', 'Unpaid leave'],
  ['other', 'Other'],
];
export const leaveLabel = v => LEAVE_TYPES.find(([k]) => k === v)?.[1] ?? v;

export const REQUEST_STATUSES = ['pending', 'approved', 'declined'];
export const STATUS_LABEL = { pending: 'Pending', approved: 'Approved', declined: 'Declined' };

// How far back a staff member may ask to adjust a day.
export const ADJUST_BACK_DAYS = 62;
