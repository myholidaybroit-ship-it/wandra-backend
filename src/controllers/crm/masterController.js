import { crudFactory } from '../crudFactory.js'
import Destination from '../../models/Destination.js'
import Hotel from '../../models/Hotel.js'
import Cab from '../../models/Cab.js'
import ServiceLocation from '../../models/ServiceLocation.js'
import Activity from '../../models/Activity.js'
import City from '../../models/City.js'

/** Straight tenant-scoped CRUD for the master-data resources.
 *  `uploadFields` pushes any data-URL image/gallery values to Cloudinary server-side. */
export const destinations = crudFactory(Destination, { searchable: ['name', 'location', 'features'], filters: ['type'], uploadFields: ['image', 'gallery'], uploadFolder: 'destinations' })
export const hotels = crudFactory(Hotel, { searchable: ['name', 'city', 'roomTypes', 'destination'], filters: ['destination', 'city'], uploadFields: ['image', 'gallery'], uploadFolder: 'hotels' })
export const cabs = crudFactory(Cab, { searchable: ['name', 'type', 'city', 'destination'], filters: ['status', 'type', 'destination', 'city'], uploadFields: ['image', 'gallery'], uploadFolder: 'cabs' })
export const services = crudFactory(ServiceLocation, { searchable: ['name', 'serviceType', 'city', 'destination'], filters: ['destination', 'city'], uploadFields: ['image', 'gallery'], uploadFolder: 'services' })
export const activities = crudFactory(Activity, { searchable: ['name', 'category', 'city', 'destination'], filters: ['destination', 'city'], uploadFields: ['image', 'gallery'], uploadFolder: 'activities' })
export const cities = crudFactory(City, { sort: 'name', searchable: ['name', 'destination', 'state'], filters: ['destination'], uploadFields: ['image', 'gallery'], uploadFolder: 'cities' })
