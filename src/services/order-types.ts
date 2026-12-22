export type OrderStatus =
  | 'PAYMENT_PENDING'
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: OrderStatus;
  subtotal_paise: number;
  delivery_fee_paise: number;
  total_paise: number;
  surge_multiplier: number;
  currency: string;
  items_json: string;
  delivery_lat: number;
  delivery_lng: number;
  delivery_address: string | null;
  payment_status: PaymentStatus;
  assigned_rider_id: string | null;
  cancellation_reason: string | null;
  cancelled_by: string | null;
  created_at: number;
  updated_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
}

export interface StoredOrderItem {
  menu_item_id: string | null;
  name: string;
  quantity: number;
  unit_price_paise: number;
  line_total_paise: number;
}

export interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'ACTIVE' | 'ACCEPTED' | 'EXPIRED' | 'CANCELLED';
  attempt: number;
  distance_km: number;
  pickup_distance_km: number;
  payout_paise: number;
  surge_multiplier: number;
  batched: number;
  created_at: number;
  expires_at: number;
  responded_at: number | null;
}

export interface AssignmentRow {
  id: string;
  order_id: string;
  rider_id: string;
  offer_id: string;
  status: 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
  assigned_at: number;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
}
